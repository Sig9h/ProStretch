// swift-check/main.swift — checks on a Mac that the app's Swift signal processing (ProStretchSpecCodec and stemSeparate in ProStretchStemsCore.swift) matches PyTorch.
// It is compiled together with that file, and is named main.swift so that it may hold the program's top-level code:
//   swiftc -O app/ios/App/App/ProStretchStemsCore.swift tools/separate/swift-check/main.swift -o /tmp/swift-check
//   /tmp/swift-check <dir> [layout nfft hop chunk sources]      (left out = scnet 4096 1024 132300 4)
// <dir> is the folder codec-check.mjs reads: x.f32 (the two channels of audio), spec.f32 (the torch.stft result), out.f32 (the model's output), y.f32 (the whole
// PyTorch model's result) and, for a model with a waveform branch, wave_out.f32. dump.py writes them for SCNet, export_spec.py with DUMP=<dir> for the other layouts.
import Foundation
func load(_ p: String) -> [Float] { let d = try! Data(contentsOf: URL(fileURLWithPath: p)); return d.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) } }
func db(_ a: [Float], _ b: [Float]) -> Double { var e = 0.0, p = 0.0; for i in 0..<b.count { let d = Double(a[i] - b[i]); e += d * d; p += Double(b[i]) * Double(b[i]) }; return 10 * log10(e / p) }
let args = CommandLine.arguments
guard args.count > 1 else { print("usage: swift-check <dir> [layout nfft hop chunk sources]"); exit(2) }
let dir = args[1], lay = args.count > 2 ? args[2] : "scnet", nf = args.count > 3 ? Int(args[3])! : 4096, hp = args.count > 4 ? Int(args[4])! : 1024, cs = args.count > 5 ? Int(args[5])! : 132300
let src = args.count > 6 ? Int(args[6])! : 4
let x = load(dir + "/x.f32"), spec = load(dir + "/spec.f32"), out = load(dir + "/out.f32"), y = load(dir + "/y.f32")
let c = ProStretchSpecCodec(layout: lay, nfft: nf, hop: hp, chunk: cs, sources: src)!
let wave: [Float]? = FileManager.default.fileExists(atPath: dir + "/wave_out.f32") ? load(dir + "/wave_out.f32") : nil
print(lay, "T", c.frames, "F", c.bins, "sizes", c.inSize == spec.count, c.outSize == out.count)
var mine = [Float](repeating: 0, count: c.inSize)
var t = Date()
x.withUnsafeBufferPointer { p in mine.withUnsafeMutableBufferPointer { c.encode(left: p.baseAddress!, right: p.baseAddress! + cs, into: $0.baseAddress!) } }
print(String(format: "encode vs torch.stft: %.1f dB  %.0f ms", db(mine, spec), -t.timeIntervalSinceNow * 1000))
var flat = [Float](repeating: 0, count: y.count); t = Date()
out.withUnsafeBufferPointer { o in flat.withUnsafeMutableBufferPointer { f in for s in 0..<src { for ch in 0..<2 {
    if let w = wave { w.withUnsafeBufferPointer { c.decode(o.baseAddress!, source: s, channel: ch, wave: $0.baseAddress! + (s * 2 + ch) * cs, into: f.baseAddress! + (s * 2 + ch) * cs) } }
    else { c.decode(o.baseAddress!, source: s, channel: ch, into: f.baseAddress! + (s * 2 + ch) * cs) } } } } }
print(String(format: "decode(model out) vs torch full model: %.1f dB  %.0f ms", db(flat, y), -t.timeIntervalSinceNow * 1000))
// cutting a whole song into chunks and overlap-adding: with model = "every source returns the input unchanged", any length should join back into the original sound
for n in (lay == "scnet" ? [50000, 132300, 200000, 132300 * 2 + 77] : []) {
    var got = [Int16](repeating: 0, count: 2 * src * n), covered = 0
    let L = (0..<n).map { Float(sin(Double($0) * 0.013)) * 0.5 }, R = (0..<n).map { Float(cos(Double($0) * 0.007)) * 0.4 }
    let ok = stemSeparate(length: n, codec: c, read: { st, cnt in
        var l = [Float](repeating: 0, count: cnt), r = l; for i in 0..<min(cnt, n - st) { l[i] = L[st + i]; r[i] = R[st + i] }; return [l, r] },
        run: { s, _ in var o = [Float](repeating: 0, count: c.outSize); for k in 0..<src { o.replaceSubrange(k * s.count..<(k + 1) * s.count, with: s) }; return (o, nil) },
        emit: { st, cnt, b in precondition(st == covered); covered += cnt; for ch in 0..<2 * src { for i in 0..<cnt { got[ch * n + i + st] = b[ch * cnt + i] } } },
        progress: { _, _ in }, stopped: { false })
    var e = 0.0, p = 0.0
    for i in 0..<n { let d = Double(got[(2 * src - 2) * n + i]) / 32767 - Double(L[i]), d2 = Double(got[(2 * src - 1) * n + i]) / 32767 - Double(R[i]); e += d * d + d2 * d2; p += Double(L[i] * L[i] + R[i] * R[i]) }
    print("stitch n=\(n): ok=\(ok) covered=\(covered == n)", String(format: "%.1f dB", 10 * log10(e / p)))
}
