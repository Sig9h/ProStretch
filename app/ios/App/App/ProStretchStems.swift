// ProStretchStems.swift — the native half of stem separation (iOS): models run on Core ML (built into the system, no third-party runtime),
// and decoding, spectral transforms and chunk overlap-add are done here (ProStretchStemsCore.swift); the web side only handles the UI and storing the results.
//
// Web → plugin (all on ProStretchFolder):
//   stemsModels()                         → { ids: [installed model ids] }
//   stemsInstall({ id, files: [{ path, url, size, sha256 }] })   download the files of an .mlpackage (path = relative path inside the package),
//                                           check size and sha256, and compile and store it in a form this device can run. → {}
//                                           Fails with a code: SIZE / CHECKSUM (not the expected file), CANCELLED, INSTALL (anything else).
//   stemsInstallState({ id })             → { got, total } (download progress; not downloading → both 0)
//   stemsInstallCancel({ id })            → {} (give up installing this model: its stemsInstall then fails with CANCELLED)
//   stemsRemoveModel({ id })              → {}
//   stemsRun({ model, url, rate, chunk, nfft, hop, sources, layout?, window?, normalized?, wave?, residual?, headroom?, rest? })
//                                         start separating the song at url (layout and the rest: see ProStretchStemsCore.swift; wave = the model has a waveform branch;
//                                         residual = one extra stem "original minus the sources"; headroom = stems are stored divided by this, 1..8; rest: see stemsRest).
//                                         → { length (samples at rate), block, scale (the headroom used) }
//   stemsPoll()                           → { state: "running" | "done" | "stopped" | "error" | "idle", message, done, total, sec,
//                                             blocks: [{ index, start, count, url }] }   newly finished blocks (16-bit, ordered [stem][channel]), each reported only once
//   stemsDrop({ urls: [...] })            the page has stored these blocks; the temp files can be deleted
//   stemsCancel()
//   stemsRest({ factor })                 after each section, pause for "the time the section took × factor" (0 = full speed); applies at once to the song in progress
// One song at a time.
import Foundation
import Capacitor
import CoreML
import CryptoKit

final class ProStretchStemsJob {
    let lock = NSLock()
    var state = "running", message = ""
    var done = 0, total = 1
    var pending: [[String: Any]] = []
    var stop = false
    let t0 = Date()
}

enum ProStretchStems {
    static let queue = DispatchQueue(label: "prostretch.stems", qos: .userInitiated)
    static let lock = NSLock()
    static var job: ProStretchStemsJob?
    static var installing: [String: (got: Int64, total: Int64)] = [:]
    static var installStopped: Set<String> = []                 // installs asked to give up (under lock)
    static var installTask: [String: URLSessionDownloadTask] = [:]   // the download under way for each (under lock)
    static var rest: Double = 0        // after each section, pause for "the time this section took × rest" (batch separation's "low impact"); stemsRest can change it at any time
    static var modelsDir: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("stems-models", isDirectory: true)
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        // installed models can be installed again (from the app package, a download or an import): keep the folder (and everything in it) out of iCloud and device backups
        var u = base, rv = URLResourceValues()
        rv.isExcludedFromBackup = true
        try? u.setResourceValues(rv)
        return u
    }
    static let blockDir = FileManager.default.temporaryDirectory.appendingPathComponent("prostretch-stems", isDirectory: true)
    static func okId(_ id: String) -> Bool { !id.isEmpty && id.count <= 64 && id.allSatisfy { $0.isLetter || $0.isNumber || $0 == "." || $0 == "_" || $0 == "-" } && !id.hasPrefix(".") }
    static func compiled(_ id: String) -> URL { modelsDir.appendingPathComponent(id + ".mlmodelc", isDirectory: true) }

    static func sha256(of url: URL) -> String? {
        guard let h = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? h.close() }
        var hasher = SHA256()
        while true {
            let piece: Data?
            do { piece = try h.read(upToCount: 1 << 20) } catch { return nil }      // a read error: no checksum (the install then fails its check instead of the app raising an exception)
            guard let d = piece, !d.isEmpty else { break }
            hasher.update(data: d)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    /// model file URL → a readable address: https downloads as usual; capacitor://localhost/… is a file shipped inside the app (the bundled model), read straight from the bundle
    static func source(_ str: String) -> URL? {
        guard let u = URL(string: str) else { return nil }
        if u.scheme == "https" { return u }
        if u.scheme == "capacitor", u.host == "localhost", let pub = Bundle.main.url(forResource: "public", withExtension: nil), !u.path.contains("..") { return pub.appendingPathComponent(u.path) }
        return nil
    }
}

extension ProStretchFolderPlugin {
    @objc func stemsModels(_ call: CAPPluginCall) {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: ProStretchStems.modelsDir.path)) ?? []
        call.resolve(["ids": names.filter { $0.hasSuffix(".mlmodelc") }.map { String($0.dropLast(9)) }])
    }

    @objc func stemsInstallState(_ call: CAPPluginCall) {
        ProStretchStems.lock.lock(); let s = ProStretchStems.installing[call.getString("id") ?? ""]; ProStretchStems.lock.unlock()
        call.resolve(["got": Double(s?.got ?? 0), "total": Double(s?.total ?? 0)])
    }

    @objc func stemsInstallCancel(_ call: CAPPluginCall) {
        let id = call.getString("id") ?? ""
        ProStretchStems.lock.lock()
        let task = ProStretchStems.installTask[id]
        if ProStretchStems.installing[id] != nil { ProStretchStems.installStopped.insert(id) }
        ProStretchStems.lock.unlock()
        task?.cancel()
        call.resolve()
    }

    @objc func stemsRemoveModel(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), ProStretchStems.okId(id) else { call.reject("BAD_ID"); return }
        try? FileManager.default.removeItem(at: ProStretchStems.compiled(id))
        call.resolve()
    }

    @objc func stemsInstall(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), ProStretchStems.okId(id), let files = call.getArray("files") as? [[String: Any]], !files.isEmpty, files.count <= 16 else { call.reject("BAD_ARGS"); return }
        ProStretchStems.queue.async {
            let fm = FileManager.default
            let work = fm.temporaryDirectory.appendingPathComponent("prostretch-stems-install-" + UUID().uuidString, isDirectory: true)
            let pkg = work.appendingPathComponent(id + ".mlpackage", isDirectory: true)
            defer { try? fm.removeItem(at: work); ProStretchStems.lock.lock(); ProStretchStems.installing[id] = nil; ProStretchStems.installStopped.remove(id); ProStretchStems.installTask[id] = nil; ProStretchStems.lock.unlock() }
            let stopped = { () -> Bool in ProStretchStems.lock.lock(); defer { ProStretchStems.lock.unlock() }; return ProStretchStems.installStopped.contains(id) }
            do {
                let total = files.reduce(Int64(0)) { $0 + Int64(($1["size"] as? Double) ?? 0) }
                var got: Int64 = 0
                ProStretchStems.lock.lock(); ProStretchStems.installing[id] = (0, total); ProStretchStems.lock.unlock()
                for f in files {
                    if stopped() { call.reject("cancelled", "CANCELLED"); return }
                    guard let path = f["path"] as? String, !path.isEmpty, !path.hasPrefix("/"), !path.split(separator: "/").contains(".."), path.count < 200,
                          let str = f["url"] as? String, let src = ProStretchStems.source(str) else { call.reject("BAD_FILE"); return }
                    let dst = pkg.appendingPathComponent(path)
                    try fm.createDirectory(at: dst.deletingLastPathComponent(), withIntermediateDirectories: true)
                    if src.isFileURL { try fm.copyItem(at: src, to: dst) } else {
                        // wait synchronously for the download (this queue is a work queue anyway); the downloader puts the file in a temp location, so move it right away in the callback
                        let sem = DispatchSemaphore(value: 0); var err: Error?
                        let task = URLSession.shared.downloadTask(with: src) { tmp, resp, e in
                            if let e = e { err = e } else if let http = resp as? HTTPURLResponse, http.statusCode != 200 { err = NSError(domain: "ProStretchStems", code: http.statusCode) }
                            else if let tmp = tmp { do { try fm.moveItem(at: tmp, to: dst) } catch let e2 { err = e2 } }
                            sem.signal()
                        }
                        let base = got
                        let obs = task.progress.observe(\.completedUnitCount) { p, _ in ProStretchStems.lock.lock(); ProStretchStems.installing[id] = (base + p.completedUnitCount, total); ProStretchStems.lock.unlock() }
                        ProStretchStems.lock.lock(); ProStretchStems.installTask[id] = task; let late = ProStretchStems.installStopped.contains(id); ProStretchStems.lock.unlock()
                        if late { task.cancel() }                // asked to give up between the check above and here
                        task.resume(); sem.wait(); obs.invalidate()
                        ProStretchStems.lock.lock(); ProStretchStems.installTask[id] = nil; ProStretchStems.lock.unlock()
                        if stopped() { call.reject("cancelled", "CANCELLED"); return }
                        if let err = err { throw err }
                    }
                    let size = ((try? fm.attributesOfItem(atPath: dst.path))?[.size] as? NSNumber)?.int64Value ?? -1
                    if let want = f["size"] as? Double, want > 0, Int64(want) != size { call.reject("size mismatch", "SIZE"); return }
                    if let want = f["sha256"] as? String, !want.isEmpty, ProStretchStems.sha256(of: dst) != want.lowercased() { call.reject("checksum mismatch", "CHECKSUM"); return }
                    got += max(0, size)
                    ProStretchStems.lock.lock(); ProStretchStems.installing[id] = (got, total); ProStretchStems.lock.unlock()
                }
                if stopped() { call.reject("cancelled", "CANCELLED"); return }
                let built = try MLModel.compileModel(at: pkg)          // compile into a form this device can load directly (in the temp folder; it must be moved by us)
                let dst = ProStretchStems.compiled(id)
                try? fm.removeItem(at: dst)
                try fm.moveItem(at: built, to: dst)
                call.resolve()
            } catch { call.reject("INSTALL", nil, error) }
        }
    }

    @objc func stemsRun(_ call: CAPPluginCall) {
        guard let id = call.getString("model"), ProStretchStems.okId(id), let str = call.getString("url"), let url = URL(string: str) else { call.reject("BAD_ARGS"); return }
        let rate = call.getDouble("rate") ?? 44100, chunk = call.getInt("chunk") ?? 0, nfft = call.getInt("nfft") ?? 4096, hop = call.getInt("hop") ?? 1024, sources = call.getInt("sources") ?? 0
        ProStretchStems.lock.lock()
        if let j = ProStretchStems.job, j.state == "running" { ProStretchStems.lock.unlock(); call.reject("BUSY"); return }
        let job = ProStretchStemsJob(); ProStretchStems.job = job
        ProStretchStems.rest = max(0, call.getDouble("rest") ?? 0)
        ProStretchStems.lock.unlock()
        let needWave = call.getBool("wave") ?? false, residual = call.getBool("residual") ?? false
        let headroom = Float(max(1, min(8, call.getDouble("headroom") ?? 1)))      // headroom when storing stems; how much was used is reported back in the result (scale)
        guard let codec = ProStretchSpecCodec(layout: call.getString("layout") ?? "scnet", nfft: nfft, hop: hop, chunk: chunk, sources: sources, window: call.getString("window"), normalized: call.getBool("normalized")), sources <= 8 else { job.state = "error"; call.reject("BAD_MODEL"); return }
        let fm = FileManager.default
        try? fm.removeItem(at: ProStretchStems.blockDir)
        try? fm.createDirectory(at: ProStretchStems.blockDir, withIntermediateDirectories: true)
        let fail = { (m: String) in job.lock.lock(); job.state = "error"; job.message = m; job.lock.unlock() }
        do {
            let src = try ProStretchPcmSource(url: url, outRate: rate)
            guard src.length > 0 else { fail("EMPTY"); call.reject("EMPTY"); return }
            call.resolve(["length": src.length, "block": chunk / 2, "scale": Double(headroom)])
            ProStretchStems.queue.async {
                let cfg = MLModelConfiguration(); cfg.computeUnits = .all
                guard let model = try? MLModel(contentsOf: ProStretchStems.compiled(id), configuration: cfg) else { fail("MODEL"); return }
                // inputs / outputs are recognised by name: spec, wave → out, wave_out; simpler models have just one input and one output with any names
                let ins = Array(model.modelDescription.inputDescriptionsByName.keys), outs = Array(model.modelDescription.outputDescriptionsByName.keys)
                guard let inName = ins.contains("spec") ? "spec" : ins.first, let outName = outs.contains("out") ? "out" : outs.first else { fail("MODEL"); return }
                let inWave = needWave ? (ins.contains("wave") ? "wave" : nil) : nil, outWave = needWave ? (outs.contains("wave_out") ? "wave_out" : nil) : nil
                if needWave && (inWave == nil || outWave == nil) { fail("MODEL_WAVE"); return }
                let shape = [1, 4, codec.bins, codec.frames]
                var index = 0
                let ok = stemSeparate(length: src.length, codec: codec, needWave: needWave, residual: residual, headroom: headroom,
                    read: { st, n in try? src.span(st, st + n) },
                    run: { spec, wave in
                        // a section's input and output are a dozen or so MB each: release them after use, do not let them pile up until the whole song is done
                        let t1 = Date()
                        defer { ProStretchStems.lock.lock(); let r = ProStretchStems.rest; ProStretchStems.lock.unlock(); if r > 0 { Thread.sleep(forTimeInterval: min(5, -t1.timeIntervalSinceNow * r)) } }
                        return autoreleasepool {
                            var feed: [String: Any] = [inName: MLMultiArray(MLShapedArray<Float>(scalars: spec, shape: shape))]
                            if let w = wave, let n = inWave { feed[n] = MLMultiArray(MLShapedArray<Float>(scalars: w, shape: [1, 2, codec.chunk])) }
                            guard let input = try? MLDictionaryFeatureProvider(dictionary: feed), let res = try? model.prediction(from: input), let out = res.featureValue(for: outName)?.multiArrayValue else { return nil }
                            var wout: [Float]? = nil
                            if let n = outWave { guard let a = res.featureValue(for: n)?.multiArrayValue else { return nil }; wout = MLShapedArray<Float>(converting: a).scalars }
                            return (MLShapedArray<Float>(converting: out).scalars, wout)
                        }
                    },
                    emit: { st, count, pcm in
                        let file = ProStretchStems.blockDir.appendingPathComponent("\(index).s16")
                        let data = pcm.withUnsafeBufferPointer { Data(buffer: $0) }
                        if (try? data.write(to: file)) == nil { job.lock.lock(); job.stop = true; job.message = "WRITE"; job.lock.unlock(); return }
                        job.lock.lock(); job.pending.append(["index": index, "start": st, "count": count, "url": file.absoluteString]); job.lock.unlock()
                        index += 1
                    },
                    progress: { d, t in job.lock.lock(); job.done = d; job.total = t; job.lock.unlock() },
                    stopped: { job.lock.lock(); defer { job.lock.unlock() }; return job.stop })
                job.lock.lock()
                if job.state == "running" { job.state = ok ? "done" : (job.stop && job.message.isEmpty ? "stopped" : "error"); if !ok && job.message.isEmpty && !job.stop { job.message = "RUN" } }
                job.lock.unlock()
            }
        } catch { fail("DECODE"); call.reject("DECODE", nil, error) }
    }

    @objc func stemsPoll(_ call: CAPPluginCall) {
        ProStretchStems.lock.lock(); let job = ProStretchStems.job; ProStretchStems.lock.unlock()
        guard let j = job else { call.resolve(["state": "idle", "blocks": []]); return }
        j.lock.lock()
        let blocks = j.pending; j.pending.removeAll()
        let res: [String: Any] = ["state": j.state, "message": j.message, "done": j.done, "total": j.total, "sec": -j.t0.timeIntervalSinceNow, "blocks": blocks]
        j.lock.unlock()
        call.resolve(res)
    }

    @objc func stemsDrop(_ call: CAPPluginCall) {
        for s in (call.getArray("urls") as? [String]) ?? [] {
            if let u = URL(string: s), u.isFileURL, u.deletingLastPathComponent().standardizedFileURL == ProStretchStems.blockDir.standardizedFileURL { try? FileManager.default.removeItem(at: u) }
        }
        call.resolve()
    }

    @objc func stemsRest(_ call: CAPPluginCall) {
        ProStretchStems.lock.lock(); ProStretchStems.rest = max(0, call.getDouble("factor") ?? 0); ProStretchStems.lock.unlock()
        call.resolve()
    }

    @objc func stemsCancel(_ call: CAPPluginCall) {
        ProStretchStems.lock.lock(); let job = ProStretchStems.job; ProStretchStems.lock.unlock()
        if let j = job { j.lock.lock(); j.stop = true; j.lock.unlock() }
        call.resolve()
    }
}
