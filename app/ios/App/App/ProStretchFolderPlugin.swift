// ProStretchFolderPlugin.swift — ProStretch's native plugin (iOS). The page reaches all of it under one name, ProStretchFolder: picking a folder, remembering it, listing its songs
// and keeping its library file, songs picked one by one, reading files in pieces, staying awake while music plays, haptics, safe areas, appearance, saving exports,
// the diagnostic log, section decoding and stem separation (the last one is in ProStretchStems.swift).
//
// The methods, grouped by the file on the web side (under player/) that calls them. Failures carry a code (CANCELLED, GONE…) the page tells them apart by.
//
// platform/native.js
//   pickFolder()     shows the system Files folder picker → { name, files: [{ url, path, size, mtime }], token }, and remembers the folder.
//     token: a new one every time a folder becomes the folder in use; the page passes it back when reading / writing that folder's library file.
//     A folder that cannot be read (READ), or that has no songs while a folder is in use, changes nothing: the folder in use, its token and the remembered folder stay
//     (no songs → { name, files: [] } without a token). Closed without choosing → CANCELLED
//   pickFiles({ multiple, replace })  shows the system Files song picker (one or several songs; multiple = false allows only one) → { files: [...] }. The chosen songs are copied into
//     the app's temp folder ("the last folder" is not changed). replace = true (the default): these songs become the page's list, so the copies made for the previous list are deleted;
//     replace = false: the songs are only processed and the list stays, and so do the copies it plays (see pickedDir)
//   reopenFolder()   reopens the last folder (the bookmark is stored in UserDefaults), returning the same as pickFolder; if the folder is gone (deleted, moved somewhere the bookmark cannot follow)
//     → fails with code = "GONE"; none remembered → "NONE"
//   lastFolderName() the last folder's name and whether it still exists → { name, exists, remembered } (remembered = a folder was remembered; name = null when the name is unknown)
//   rescanFolder({ token })  lists the folder in use again (songs may have been added or removed) → { files, partial }; nothing is switched and the token stays valid.
//     partial = part of the folder could not be read, so a song missing from files is not necessarily gone. The token is another folder's → STALE; the folder is not there → GONE
//   readLibrary({ token })  reads the library file in the folder in use (.prostretch.json) → { data: text } (no such file, or the token is another folder's: data = null); unreadable → READ
//   writeLibrary({ data, token })  writes that file (replacing it entirely; written to a temp file first and swapped in, so an interrupted write never leaves a broken file).
//     The token is another folder's → STALE, nothing is written (one folder's data never ends up in another); no folder in use → NOFOLDER
//     analysis results and the user's per-song settings live in the folder and travel with it: after the folder is moved, renamed or taken to a new phone, picking it again needs no re-analysis
//   readRange({ url, offset, length })  reads a piece (length = -1 reads to the end) → { data: base64 }. The page normally fetches the file URL directly and only uses this if that fails
//   setPlaying({ playing })  the page starts / stops playing: while playing, the app's own process plays inaudible silence (see setKeepAlive), continuing for 1 more minute after a pause.
//     The app's session "mixes with others" (AppDelegate), so it and the page's sound never interrupt each other. When a call or the like ends, the page is told to continue via the prostretchaudio event on window;
//     when headphones are unplugged the page is told to stop.
//     "Now playing" on the lock screen comes from the page's Media Session (WebKit hands it to the system); nothing is set here, so the two do not fight.
//   haptic({ kind, intensity })  haptics: the system's three feedback kinds (haptics.js on the web side decides when to use which)
//     selection → UISelectionFeedbackGenerator; light / medium / heavy / rigid / soft → UIImpactFeedbackGenerator (with an optional intensity 0..1);
//     success / warning / error → UINotificationFeedbackGenerator
//   safeArea()  the safe areas on the four screen edges → { top, bottom, left, right, radius?, cornerLeft?, cornerTop? } (a fallback when the page's env() occasionally reports 0; radius = the screen / window corner radius, iOS 26+ only;
//     cornerLeft / cornerTop = how far to stay clear of an iPad window's controls, iPadOS 26+ only)
//   setAppearance({ mode })  the appearance chosen in the page's settings: auto (follow the system) / light / dark; the whole window follows it
//   saveBegin({ name }) / saveChunk({ data: base64 }) / saveEnd()  saving an exported file: a WAV of tens of MB cannot cross the JS bridge in one go,
//     so a temp file is opened first and written piece by piece, then the system share sheet appears ("Save to Files", AirDrop…) → { cancelled }
// platform/transparency.js
//   reduceTransparency()  the system's Reduce Transparency → { reduce }. WebKit has no prefers-reduced-transparency media query, so this is how the page learns the setting;
//     when it changes, the page is told with the prostretchtransparency event on window ({ reduce })
// platform/diag.js (the diagnostic log, see ProStretchLog)
//   logAdd({ text })  adds a line; logRead() → { text }: the whole log; logClear() empties it
//   logSession({ state: "start" | "hide" })  the page says when it starts and when it leaves normally; start → { abnormal: "page" | "app" | null, background, reason }: whether the previous run ended abnormally
// audio/native-pcm.js (native section decoding, see ProStretchPcm at the bottom)
//   pcmOpen({ url, rate }) → { id, length, rate, fileRate, frames }; pcmRead({ id, from, count, native, background }) → { url, frames }; pcmClose({ id }):
//     the song is never decoded whole into memory; only the page the web side wants is decoded. Decoded samples are written to a temp file (the left channel as one run of floats, then the right),
//     and the page reads them as binary by file URL, not as base64 over the JS bridge. native = true: at the file's own sample rate; background = true: not urgent, done at low priority.
//     At most 4 songs stay open; reading one that was pushed out → CLOSED (the page opens it again)
//   pcmPeaks({ id, bins, from, count }) → { rms: [count numbers] }  loudness for the waveform progress bar, computed here so the audio itself never crosses to the page
// stems/stems.js (stem separation on Core ML; the methods and their parameters are listed in ProStretchStems.swift)
//   stemsModels() / stemsInstall() / stemsInstallState() / stemsInstallCancel() / stemsRemoveModel()  the installed models
//   stemsRun() / stemsPoll() / stemsDrop() / stemsCancel() / stemsRest()  separating one song and collecting the result block by block
//
// Folders of other apps ("On My iPhone" in Files, iCloud Drive, cloud storage) need startAccessingSecurityScopedResource before they can be read;
// once opened, the whole app process can read the files inside (Capacitor's file URLs included) until the folder changes.
import UIKit
import Capacitor
import UniformTypeIdentifiers
import AVFoundation
import Accelerate
import AudioToolbox
import os

/// A message for the user (it reaches the page's status line) in the system's language: the English text is the key, the translations are in <language>.lproj/Localizable.strings
private func loc(_ key: String, _ args: CVarArg...) -> String { String(format: NSLocalizedString(key, comment: ""), arguments: args) }

@objc(ProStretchFolderPlugin)
public class ProStretchFolderPlugin: CAPPlugin, CAPBridgedPlugin, UIDocumentPickerDelegate {
    private var cornerProbe: UIView?      // the invisible view used to measure the screen corner radius (see safeArea)

    /// Background colour of the web view and the layer behind it: the middle colour of the page background's gradient (the no-cover set; light #E3E9FB, dark #141224), following the appearance.
    /// Otherwise it is white: at the moment of rotation, the parts of the new size the page has not drawn yet show as a large white area (a white flash in dark mode).
    /// Also starts watching the system's Reduce Transparency (see reduceTransparency), installs the bundled songs and deletes the copies of songs picked in a previous run.
    override public func load() {
        NotificationCenter.default.addObserver(self, selector: #selector(reduceTransparencyChanged(_:)), name: UIAccessibility.reduceTransparencyStatusDidChangeNotification, object: nil)
        Self.songsReady.enter()
        DispatchQueue.global(qos: .userInitiated).async { Self.installSongs(); Self.songsReady.leave() }
        folderQueue.async { try? FileManager.default.removeItem(at: Self.pickedDir) }      // copies of songs picked in a previous run (see pickedDir)
        DispatchQueue.main.async {
            let bg = UIColor { $0.userInterfaceStyle == .dark ? UIColor(red: 0.08, green: 0.07, blue: 0.14, alpha: 1) : UIColor(red: 0.89, green: 0.914, blue: 0.984, alpha: 1) }
            if let web = self.bridge?.webView {
                web.isOpaque = false
                web.backgroundColor = bg
                web.scrollView.backgroundColor = bg
                web.underPageBackgroundColor = bg
            }
            self.bridge?.viewController?.view.backgroundColor = bg
        }
    }
    /// On first launch, puts the bundled songs (player/samples, copied into the web build) into a folder of the app's own Documents, "On My iPhone › ProStretch › Songs" in Files,
    /// and remembers it as the folder in use when none is remembered: the app opens with songs to play without any of one's own (App Review tests on a device with none),
    /// and the folder is an ordinary one the user can add songs to in Files. Only once: a folder the user deleted stays deleted, and another folder chosen later stays chosen.
    /// FileManager copies by APFS clone here (bundle and container share a volume), so the copy takes no extra space.
    /// The page asks for the last folder as soon as it starts: lastFolderName and reopenFolder wait for songsReady, so the first launch already finds the folder.
    private static let songsKey = "prostretch.songsInstalled"
    private static let songsReady = DispatchGroup()
    private static func installSongs() {
        let d = UserDefaults.standard, fm = FileManager.default
        guard !d.bool(forKey: songsKey),
              let src = Bundle.main.resourceURL?.appendingPathComponent("public/player/samples"),
              let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first,
              let songs = try? fm.contentsOfDirectory(at: src, includingPropertiesForKeys: nil).filter({ audioExtensions.contains($0.pathExtension.lowercased()) }), !songs.isEmpty else { return }
        let dest = docs.appendingPathComponent(loc("Songs"), isDirectory: true)
        do {
            try fm.createDirectory(at: dest, withIntermediateDirectories: true)
            for song in songs where !fm.fileExists(atPath: dest.appendingPathComponent(song.lastPathComponent).path) {
                try fm.copyItem(at: song, to: dest.appendingPathComponent(song.lastPathComponent))
            }
            if d.data(forKey: bookmarkKey) == nil, let mark = try? dest.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil) {
                d.set(mark, forKey: bookmarkKey); d.set(dest.lastPathComponent, forKey: folderNameKey)
            }
            d.set(true, forKey: songsKey)
        } catch { NSLog("ProStretch: songs not installed: \(error)") }   // tried again on the next launch
    }

    public let identifier = "ProStretchFolderPlugin"
    public let jsName = "ProStretchFolder"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "pickFolder", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pickFiles", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "reopenFolder", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "rescanFolder", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "lastFolderName", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readRange", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPlaying", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveBegin", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveChunk", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveEnd", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "safeArea", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setAppearance", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "reduceTransparency", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "haptic", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pcmOpen", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pcmRead", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pcmClose", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pcmPeaks", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readLibrary", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "writeLibrary", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stemsModels", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stemsInstall", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stemsInstallState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stemsInstallCancel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stemsRemoveModel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stemsRun", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stemsPoll", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stemsDrop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stemsCancel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stemsRest", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "logAdd", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "logRead", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "logClear", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "logSession", returnType: CAPPluginReturnPromise),
    ]

    private static let bookmarkKey = "prostretch.folderBookmark"
    private static let folderNameKey = "prostretch.folderName"      // the name of the last folder (so the user can be told which folder is missing even when the bookmark cannot be resolved)
    static let libraryFile = ".prostretch.json"             // the library file in the folder (dot-prefixed: hidden in the system Files app)
    private static let audioExtensions: Set<String> = ["mp3", "m4a", "mp4", "aac", "flac", "wav", "aif", "aiff", "ogg", "opus", "caf"]
    private var pendingCall: CAPPluginCall?
    private var pickingFiles = false      // what popped up this time is "choose songs" (not "choose folder")
    private var openFolder: URL?          // the folder in use (with access already opened)
    private var openScoped = false        // access to it was started here (another app's folder) and has to be stopped when the folder changes
    private var openToken = ""            // a new one every time a folder becomes the folder in use: the page passes it when reading / writing the library file, so stale requests for a previous folder do not count
    private let folderLock = NSLock()     // guards the three above: they are set on folderQueue and read from the queues the methods run on
    /// Folders are opened, and picked songs taken in, one at a time on this queue: two requests never switch folders or tidy the copies at once
    private let folderQueue = DispatchQueue(label: "prostretch.folder", qos: .userInitiated)
    private func folderInUse() -> (folder: URL?, token: String) { folderLock.lock(); defer { folderLock.unlock() }; return (openFolder, openToken) }
    /// Where songs picked one by one are kept. The system copies them into the app's temp folder; each pick is then moved into a folder of its own here
    /// (so a song's address is never used again for another file: the page and the decoder tell songs apart by address):
    ///   list/<id>/     the copies the page's list plays: deleted when another pick becomes the list
    ///   process/<id>/  the copies opened only to be processed: deleted at the next pick, whichever kind
    /// The page does not remember these songs from one run of the app to the next, so what a previous run left is deleted at start (see load).
    private static let pickedDir = FileManager.default.temporaryDirectory.appendingPathComponent("prostretch-picked", isDirectory: true)
    fileprivate var keepAlive: AVAudioEngine?   // silence played in the app's own process while music plays (see setKeepAlive)
    fileprivate var wantsPlaying = false        // whether the web side is currently "playing"
    fileprivate var interrupted = false         // currently interrupted by another sound (a call, alarm or voice assistant)
    fileprivate var audioObserving = false
    fileprivate var graceTimer: Timer?          // how long the silence keeps playing after a pause (see setPlaying)
    fileprivate var wakeTimer: Timer?           // keeps the page's process awake in the background (see setPageAwake)
    fileprivate var saveHandle: FileHandle?     // the export file being written (in the temp folder)
    fileprivate var saveURL: URL?

    // MARK: picking a folder

    @objc func pickFolder(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder])
            picker.delegate = self
            picker.allowsMultipleSelection = false
            self.pendingCall = call
            self.pickingFiles = false
            self.bridge?.viewController?.present(picker, animated: true)
        }
    }

    // MARK: picking songs (opening one or a few songs on their own, without a whole folder)

    @objc func pickFiles(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            // audio formats the system knows + a few extensions it does not necessarily classify as "audio"
            var types: [UTType] = [.audio, .mpeg4Movie]
            for ext in ["flac", "ogg", "opus", "caf"] { if let t = UTType(filenameExtension: ext), !types.contains(t) { types.append(t) } }
            // asCopy: the system copies the chosen files into the app's temp folder, so they can be read any time without holding access to another app's folder
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: true)
            picker.delegate = self
            picker.allowsMultipleSelection = call.getBool("multiple") ?? true      // false: only one song ("Open a single song to process")
            self.pendingCall = call
            self.pickingFiles = true
            self.bridge?.viewController?.present(picker, animated: true)
        }
    }

    /// The copies the system made of the chosen songs: moved into pickedDir and listed. replace = these songs become the page's list (see pickFiles in the file header)
    private func opened(files urls: [URL], replace: Bool, call: CAPPluginCall) {
        folderQueue.async {
            let fm = FileManager.default
            let songs = urls.filter { Self.audioExtensions.contains($0.pathExtension.lowercased()) }
            for other in urls where !songs.contains(other) { try? fm.removeItem(at: other) }      // not a song: the page has no use for its copy
            // no song among them: the page keeps the list it has, so the copies that list plays stay too
            guard !songs.isEmpty else { call.resolve(["files": [[String: Any]]()]); return }
            // Earlier copies go so the temp folder does not keep growing: those made for processing always (the page is done with them by the time it shows the picker again),
            // those of the list only when this pick becomes the list
            let list = Self.pickedDir.appendingPathComponent("list", isDirectory: true), process = Self.pickedDir.appendingPathComponent("process", isDirectory: true)
            try? fm.removeItem(at: process)
            if replace { try? fm.removeItem(at: list) }
            let batch = (replace ? list : process).appendingPathComponent(UUID().uuidString, isDirectory: true)
            try? fm.createDirectory(at: batch, withIntermediateDirectories: true)
            let keys: Set<URLResourceKey> = [.fileSizeKey, .contentModificationDateKey]
            var files: [[String: Any]] = []
            for song in songs {
                let moved = batch.appendingPathComponent(song.lastPathComponent)
                let url = (try? fm.moveItem(at: song, to: moved)) != nil ? moved : song      // not moved: it is read from where the system put it
                let v = try? url.resourceValues(forKeys: keys)
                files.append([
                    "url": url.absoluteString,
                    "path": url.lastPathComponent,
                    "size": v?.fileSize ?? 0,
                    "mtime": (v?.contentModificationDate?.timeIntervalSince1970 ?? 0) * 1000,
                ])
            }
            call.resolve(["files": files])
        }
    }

    public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let call = pendingCall else { return }
        pendingCall = nil
        guard let url = urls.first else { call.reject(loc("Cancelled"), "CANCELLED"); return }
        if pickingFiles { opened(files: urls, replace: call.getBool("replace") ?? true, call: call); return }
        open(url, call: call, remember: true)
    }

    public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        pendingCall?.reject(loc("Cancelled"), "CANCELLED")
        pendingCall = nil
    }

    /// the folder's display name: the app's own Documents folder ("On My iPhone › ProStretch" in Files) shows the app name, not Documents
    private func displayName(of folder: URL) -> String {
        let canon = { (u: URL) in u.standardizedFileURL.resolvingSymlinksInPath().path }
        if let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first, canon(docs) == canon(folder) {
            return (Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String) ?? "ProStretch"
        }
        return folder.lastPathComponent
    }

    // MARK: the last folder

    private func rememberedFolder() -> (url: URL, stale: Bool)? {
        guard let data = UserDefaults.standard.data(forKey: Self.bookmarkKey) else { return nil }
        var stale = false
        guard let url = try? URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale) else { return nil }
        return (url, stale)
    }

    @objc func reopenFolder(_ call: CAPPluginCall) {
        Self.songsReady.wait()
        guard let saved = rememberedFolder() else {
            if UserDefaults.standard.data(forKey: Self.bookmarkKey) != nil { call.reject(loc("The last folder can no longer be found"), "GONE") }   // remembered, but the bookmark cannot be resolved: the folder was deleted or moved somewhere else
            else { call.reject(loc("No remembered folder"), "NONE") }
            return
        }
        guard folderExists(saved.url) else { call.reject(loc("The last folder can no longer be found"), "GONE"); return }
        open(saved.url, call: call, remember: saved.stale)     // the bookmark is stale (the folder was moved): remember it again while at it
    }

    @objc func lastFolderName(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async {
            Self.songsReady.wait()
            let savedName = UserDefaults.standard.string(forKey: Self.folderNameKey)
            if let saved = self.rememberedFolder() {
                call.resolve(["name": self.displayName(of: saved.url), "exists": self.folderExists(saved.url), "remembered": true])
            } else if UserDefaults.standard.data(forKey: Self.bookmarkKey) != nil {
                call.resolve(["name": savedName ?? NSNull(), "exists": false, "remembered": true])      // the name was not recorded: null
            } else {
                call.resolve(["name": NSNull(), "exists": false, "remembered": false])
            }
        }
    }

    /// whether the folder still exists (another app's folder is only visible after opening access; the one in use is already open, do not close it)
    private func folderExists(_ url: URL) -> Bool {
        let opened = folderInUse().folder == url ? false : url.startAccessingSecurityScopedResource()
        defer { if opened { url.stopAccessingSecurityScopedResource() } }
        var isDir: ObjCBool = false
        return FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir) && isDir.boolValue
    }

    // MARK: listing songs

    /// The songs in this folder (access to it is open), and what went wrong if part of it could not be read
    private func songs(in folder: URL, named name: String) -> (files: [[String: Any]], error: NSError?) {
        let keys: [URLResourceKey] = [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]
        let base = folder.standardizedFileURL.resolvingSymlinksInPath().pathComponents
        var files: [[String: Any]] = []
        var readError: Error?
        // folders on cloud storage and the like must be read through NSFileCoordinator for their content to be prepared
        var coordError: NSError?
        NSFileCoordinator().coordinate(readingItemAt: folder, options: [.withoutChanges], error: &coordError) { url in
            guard let walker = FileManager.default.enumerator(at: url, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles, .skipsPackageDescendants], errorHandler: { _, err in readError = err; return true }) else { return }
            for case let file as URL in walker {
                guard Self.audioExtensions.contains(file.pathExtension.lowercased()),
                      let v = try? file.resourceValues(forKeys: Set(keys)), v.isRegularFile == true else { continue }
                let parts = file.standardizedFileURL.resolvingSymlinksInPath().pathComponents
                let rel = parts.count > base.count && Array(parts.prefix(base.count)) == base ? parts.dropFirst(base.count).joined(separator: "/") : file.lastPathComponent
                files.append([
                    "url": file.absoluteString,
                    "path": name + "/" + rel,
                    "size": v.fileSize ?? 0,
                    "mtime": (v.contentModificationDate?.timeIntervalSince1970 ?? 0) * 1000,
                ])
            }
        }
        return (files, coordError ?? (readError as NSError?))
    }

    @objc func rescanFolder(_ call: CAPPluginCall) {
        let want = call.getString("token") ?? ""
        folderQueue.async {
            let use = self.folderInUse()
            guard let folder = use.folder, want == use.token else { call.reject(loc("The folder has changed"), "STALE"); return }
            guard self.folderExists(folder) else { call.reject(loc("The last folder can no longer be found"), "GONE"); return }
            let (files, error) = self.songs(in: folder, named: self.displayName(of: folder))
            call.resolve(["files": files, "partial": error != nil])
        }
    }

    /// Lists the folder's songs and makes it the folder in use. The folder is read first and switched to only once that worked:
    /// one that cannot be read, or that has no songs while a folder is in use, leaves the folder in use, its token and the remembered folder as they are
    /// (the page keeps its list in both cases, and goes on reading that folder's songs and writing its library file).
    private func open(_ folder: URL, call: CAPPluginCall, remember: Bool) {
        folderQueue.async {
            let current = self.folderInUse().folder
            let same = current == folder                                              // the folder in use, opened again: access to it is open already
            let scoped = !same && folder.startAccessingSecurityScopedResource()
            let name = self.displayName(of: folder)
            let (files, error) = self.songs(in: folder, named: name)
            let failure = files.isEmpty ? error : nil
            if failure != nil || (files.isEmpty && current != nil) {
                if scoped { folder.stopAccessingSecurityScopedResource() }
                if let err = failure { call.reject(loc("Unable to read this folder: %@", err.localizedDescription), "READ", err) }
                else { call.resolve(["name": name, "files": files]) }                 // no token: nothing was switched
                return
            }
            let token = UUID().uuidString
            self.folderLock.lock()
            let before = (same || !self.openScoped) ? nil : self.openFolder       // the folder given up, if access to it has to be stopped
            if !same { self.openFolder = folder; self.openScoped = scoped }
            self.openToken = token
            self.folderLock.unlock()
            before?.stopAccessingSecurityScopedResource()
            if remember, let data = try? folder.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil) {
                UserDefaults.standard.set(data, forKey: Self.bookmarkKey)
            }
            UserDefaults.standard.set(name, forKey: Self.folderNameKey)      // record it on every open (following renames too): so the user can be told which one is missing
            call.resolve(["name": name, "files": files, "token": token])
        }
    }

    // MARK: reading in pieces (fallback)

    @objc func readRange(_ call: CAPPluginCall) {
        guard let s = call.getString("url"), let url = URL(string: s) else { call.reject(loc("Invalid address"), "ARG"); return }
        let offset = UInt64(max(0, call.getInt("offset") ?? 0))
        let length = call.getInt("length") ?? -1
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                let handle = try FileHandle(forReadingFrom: url)
                defer { try? handle.close() }
                try handle.seek(toOffset: offset)
                let data = (length < 0 ? try handle.readToEnd() : try handle.read(upToCount: length)) ?? Data()
                call.resolve(["data": data.base64EncodedString()])
            } catch {
                call.reject(loc("Unable to read this file: %@", error.localizedDescription), "READ", error)
            }
        }
    }
}

// MARK: the library file in the folder

extension ProStretchFolderPlugin {
    @objc func readLibrary(_ call: CAPPluginCall) {
        let use = folderInUse()
        guard let folder = use.folder, (call.getString("token") ?? use.token) == use.token else { call.resolve(["data": NSNull()]); return }
        DispatchQueue.global(qos: .userInitiated).async {
            let url = folder.appendingPathComponent(Self.libraryFile)
            var text: String?
            var failure: Error?
            var coordError: NSError?
            // coordinated read: for iCloud Drive files not downloaded yet, the system downloads them first
            NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordError) { u in
                guard FileManager.default.fileExists(atPath: u.path) else { return }
                do { text = try String(contentsOf: u, encoding: .utf8) } catch { failure = error }
            }
            if let err = failure ?? (text == nil && FileManager.default.fileExists(atPath: url.path) ? coordError : nil) {
                call.reject(loc("Unable to read the library file: %@", err.localizedDescription), "READ", err)    // the file exists but cannot be read: the web side then skips writing it this time, so nothing is overwritten
                return
            }
            call.resolve(["data": text ?? NSNull()])
        }
    }

    @objc func writeLibrary(_ call: CAPPluginCall) {
        let use = folderInUse()
        guard let folder = use.folder else { call.reject(loc("No folder is open"), "NOFOLDER"); return }
        guard (call.getString("token") ?? use.token) == use.token else { call.reject(loc("The folder has changed"), "STALE"); return }
        guard let text = call.getString("data"), let data = text.data(using: .utf8) else { call.reject(loc("No content"), "ARG"); return }
        DispatchQueue.global(qos: .utility).async {
            let url = folder.appendingPathComponent(Self.libraryFile)
            var failure: Error?
            var coordError: NSError?
            NSFileCoordinator().coordinate(writingItemAt: url, options: [.forReplacing], error: &coordError) { u in
                do { try data.write(to: u, options: [.atomic]) } catch { failure = error }
            }
            if let err = failure ?? coordError { call.reject(loc("Unable to write the library file: %@", err.localizedDescription), "WRITE", err); return }
            call.resolve()
        }
    }
}

// MARK: making the app process "play" while music plays

extension ProStretchFolderPlugin {
    /// How long the silence keeps playing after a pause (seconds): during this time the system does not suspend the app, so "play" and "next" on the lock screen / headphones respond immediately.
    /// Only after that is it stopped (to save power); from then on the system may suspend the app, and whether a press wakes it again is up to the system
    private static let pauseGrace: TimeInterval = 60

    @objc func setPlaying(_ call: CAPPluginCall) {
        let playing = call.getBool("playing") ?? false
        DispatchQueue.main.async {
            self.observeAudio()
            self.wantsPlaying = playing
            self.graceTimer?.invalidate(); self.graceTimer = nil
            if playing {
                self.interrupted = false
                self.setKeepAlive(true)
                self.setPageAwake(true)
            } else {
                self.graceTimer = Timer.scheduledTimer(withTimeInterval: Self.pauseGrace, repeats: false) { [weak self] _ in
                    guard let self = self, !self.wantsPlaying else { return }
                    self.setKeepAlive(false)
                    self.setPageAwake(false)
                }
            }
            call.resolve()
        }
    }

    /// The page's sound is played by WebKit in another process. With sound playing in the app process itself too (AVAudioEngine playing all-zero silence, inaudible),
    /// the system is less likely to suspend the app in the background.
    fileprivate func setKeepAlive(_ on: Bool) {
        if on {
            if keepAlive == nil {
                let engine = AVAudioEngine()
                let format = engine.mainMixerNode.outputFormat(forBus: 0)
                let silence = AVAudioSourceNode { _, _, _, bufferList -> OSStatus in
                    for buffer in UnsafeMutableAudioBufferListPointer(bufferList) { if let p = buffer.mData { memset(p, 0, Int(buffer.mDataByteSize)) } }
                    return noErr
                }
                engine.attach(silence)
                engine.connect(silence, to: engine.mainMixerNode, format: format)
                keepAlive = engine
            }
            if let engine = keepAlive, !engine.isRunning {
                do {
                    try AVAudioSession.sharedInstance().setActive(true)
                    try engine.start()
                } catch {
                    ProStretchLog.add("audio: the keep-alive silence could not start: \(error.localizedDescription)")
                }
            }
        } else if let engine = keepAlive, engine.isRunning {
            engine.pause()
        }
    }

    /// While another app's sound interrupts the page's sound for more than a few seconds, the system suspends the page's process (it plays nothing),
    /// although the app itself stays awake on its silence. A suspended page hears no lock-screen key and no "interruption ended": pressing play does nothing
    /// until the app is opened, when the queued key arrives at once. Seen on a real device with a long video in another app.
    /// An empty script sent to the page once a second in the background makes the system keep that process running to answer it.
    /// This touches no audio session (see audioInterruption for why nothing here may).
    fileprivate func setPageAwake(_ on: Bool) {
        if !on { wakeTimer?.invalidate(); wakeTimer = nil; return }
        if wakeTimer != nil { return }
        wakeTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            guard UIApplication.shared.applicationState == .background else { return }
            self?.bridge?.webView?.evaluateJavaScript("0", completionHandler: nil)
        }
    }

    // MARK: resuming after being interrupted by another sound

    /// Tells the web page (the prostretchaudio event on window, see player/platform/media-controls.js): resume = carry on, pause = stop
    fileprivate func tellPage(_ kind: String) {
        bridge?.triggerWindowJSEvent(eventName: "prostretchaudio", data: "{\"kind\":\"\(kind)\"}")
    }

    fileprivate func observeAudio() {
        if audioObserving { return }
        audioObserving = true
        let nc = NotificationCenter.default, session = AVAudioSession.sharedInstance()
        nc.addObserver(self, selector: #selector(audioInterruption(_:)), name: AVAudioSession.interruptionNotification, object: session)
        nc.addObserver(self, selector: #selector(audioRouteChanged(_:)), name: AVAudioSession.routeChangeNotification, object: session)
        nc.addObserver(self, selector: #selector(engineConfigChanged(_:)), name: .AVAudioEngineConfigurationChange, object: nil)
        nc.addObserver(self, selector: #selector(audioServicesReset(_:)), name: AVAudioSession.mediaServicesWereResetNotification, object: session)
        nc.addObserver(self, selector: #selector(appWillLeave(_:)), name: UIApplication.willResignActiveNotification, object: nil)
    }

    /// A call, alarm or voice assistant interrupted the app's session (it "mixes with others", so other apps playing music / video do not interrupt it).
    /// When it ends and the system says "you may resume": restart the keep-alive silence and tell the page to carry on (the page resumes its own sound card).
    /// Nothing here actively "takes the sound back": doing so (checking every second whether the other sound has stopped and reactivating the session if so)
    /// makes the app's session and the page's session interrupt each other: the page's sound card stays interrupted and the song is silent.
    @objc fileprivate func audioInterruption(_ note: Notification) {
        guard let info = note.userInfo,
              let raw = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        DispatchQueue.main.async {
            if type == .began {
                self.interrupted = self.wantsPlaying
            } else {
                let options = AVAudioSession.InterruptionOptions(rawValue: (info[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0)
                self.interrupted = false
                if self.wantsPlaying, options.contains(.shouldResume) {       // does nothing where the song has already carried on
                    self.setKeepAlive(true)
                    self.tellPage("resume")
                }
            }
        }
    }

    /// The user is leaving the app while a song plays: note a silence that is not running, for a song that stops in the background.
    /// It can have been stopped without anything restarting it: an interruption that ended without "you may resume", or the page closing a sound card (WebKit bug 205599).
    /// Only noted, not restarted: starting it can make the page's sound drop out
    @objc fileprivate func appWillLeave(_ note: Notification) {
        guard wantsPlaying, let engine = keepAlive, !engine.isRunning else { return }
        ProStretchLog.add("audio: leaving while a song plays, the keep-alive silence is not running")
    }

    /// the system's audio service was restarted: the old engine is unusable and the session has lost its category. Both are set up again (the category first: activated without
    /// "mixes with others" the session would interrupt the page's sound), and the page declares its own session again
    @objc fileprivate func audioServicesReset(_ note: Notification) {
        DispatchQueue.main.async {
            ProStretchLog.add("audio: the system restarted its audio service")
            self.keepAlive = nil
            try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [.mixWithOthers])
            if self.wantsPlaying { self.setKeepAlive(true) }
            self.tellPage("session")
        }
    }

    /// headphones unplugged, Bluetooth disconnected: stop as the system convention expects (otherwise it would play from the speaker)
    @objc fileprivate func audioRouteChanged(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: raw), reason == .oldDeviceUnavailable else { return }
        DispatchQueue.main.async { if self.wantsPlaying { self.tellPage("pause") } }
    }

    /// the output device changed (headphones plugged / unplugged) and the system stops the silent engine: restart it if still playing
    @objc fileprivate func engineConfigChanged(_ note: Notification) {
        DispatchQueue.main.async {
            guard let engine = self.keepAlive, (note.object as AnyObject?) === engine else { return }
            if self.wantsPlaying && !self.interrupted { self.setKeepAlive(true) }
        }
    }
}

// MARK: haptics

/// generators for haptics: kept for reuse and prepared again after each use (keeping the engine awake for a few seconds, so the next buzz is not late while dragging a value)
private enum ProStretchHaptics {
    static let selection = UISelectionFeedbackGenerator()
    static let notice = UINotificationFeedbackGenerator()
    static var impacts: [String: UIImpactFeedbackGenerator] = [:]
    static let styles: [String: UIImpactFeedbackGenerator.FeedbackStyle] = ["light": .light, "medium": .medium, "heavy": .heavy, "rigid": .rigid, "soft": .soft]
    static func impact(_ kind: String) -> UIImpactFeedbackGenerator {
        if let g = impacts[kind] { return g }
        let g = UIImpactFeedbackGenerator(style: styles[kind] ?? .light)
        impacts[kind] = g
        return g
    }
}

extension ProStretchFolderPlugin {
    /// Haptics. kind: selection / light / medium / heavy / rigid / soft / success / warning / error; intensity only applies to the five impact kinds
    @objc func haptic(_ call: CAPPluginCall) {
        let kind = call.getString("kind") ?? "light"
        let intensity = CGFloat(max(0.0, min(1.0, call.getDouble("intensity") ?? 1.0)))
        DispatchQueue.main.async {
            switch kind {
            case "selection":
                ProStretchHaptics.selection.selectionChanged(); ProStretchHaptics.selection.prepare()
            case "success": ProStretchHaptics.notice.notificationOccurred(.success)
            case "warning": ProStretchHaptics.notice.notificationOccurred(.warning)
            case "error": ProStretchHaptics.notice.notificationOccurred(.error)
            default:
                let g = ProStretchHaptics.impact(kind)
                g.impactOccurred(intensity: intensity); g.prepare()
            }
            call.resolve()
        }
    }

    // MARK: safe areas

    /// The safe areas on the four screen edges (pt). The page's env(safe-area-inset-*) occasionally stays 0 on the first launch after reinstalling; the page uses this as a fallback
    @objc func safeArea(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let view = self.bridge?.viewController?.view
            let i = view?.window?.safeAreaInsets ?? view?.safeAreaInsets ?? .zero
            var out: [String: Any] = ["top": i.top, "bottom": i.bottom, "left": i.left, "right": i.right]
            // The corner radius of the screen (window): asked from the system rather than guessed by model. iOS 26 has a public way: place an invisible view filling the window
            // whose corners are "concentric with the container"; the radius the system computes is the container's (screen / iPad window) own corner radius. Older systems have none and return nothing (the page uses its table)
            if #available(iOS 26.0, *), let window = view?.window {
                let probe = self.cornerProbe ?? {
                    let v = UIView(frame: window.bounds)
                    v.isUserInteractionEnabled = false; v.backgroundColor = .clear; v.isAccessibilityElement = false
                    v.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                    v.cornerConfiguration = .uniformCorners(radius: .containerConcentric())
                    self.cornerProbe = v
                    return v
                }()
                if probe.superview !== window { window.insertSubview(probe, at: 0) }
                probe.frame = window.bounds
                probe.layoutIfNeeded()
                let r = probe.effectiveRadius(corner: [.bottomLeft, .bottomRight])
                if r.isFinite && r >= 0 { out["radius"] = r }
            }
            // iPad windows (iPadOS 26+): the window controls (close / minimise / full screen) sit in the window's top-left corner, inside the page. The safe area does not include them;
            // the system says how far to move away from them: sideways (cornerLeft, for the top bar's content) or down (cornerTop, for things that would grow up into the corner). 0 when there are none.
            // iPad only: on an iPhone the same question measures the screen's own rounded corners, which the layout already allows for, and the top bar's cover was pushed off centre
            if #available(iOS 26.0, *), let v = view, v.traitCollection.userInterfaceIdiom == .pad {
                let plain = v.edgeInsets(for: .safeArea())
                let across = v.edgeInsets(for: .safeArea(cornerAdaptation: .horizontal)), down = v.edgeInsets(for: .safeArea(cornerAdaptation: .vertical))
                out["cornerLeft"] = max(0, across.left - plain.left)
                out["cornerTop"] = max(0, down.top - plain.top)
            }
            call.resolve(out)
        }
    }
}

// MARK: appearance

extension ProStretchFolderPlugin {
    /// The appearance from the page's settings: auto (follow the system) / light / dark. The whole window follows it (status bar text, system alerts, the page's prefers-color-scheme)
    @objc func setAppearance(_ call: CAPPluginCall) {
        let mode = call.getString("mode") ?? "auto"
        DispatchQueue.main.async {
            let style: UIUserInterfaceStyle = mode == "light" ? .light : mode == "dark" ? .dark : .unspecified
            self.bridge?.viewController?.view.window?.overrideUserInterfaceStyle = style
            call.resolve()
        }
    }
}

// MARK: Reduce Transparency

extension ProStretchFolderPlugin {
    /// Whether the system's Reduce Transparency is on (Settings → Accessibility → Display & Text Size) → { reduce }.
    /// The page asks at start; WebKit has no prefers-reduced-transparency media query to tell it
    @objc func reduceTransparency(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(["reduce": UIAccessibility.isReduceTransparencyEnabled]) }
    }

    /// The setting changed (in Settings, or with the Accessibility Shortcut while the app is in front): tell the page (the prostretchtransparency event on window, see player/platform/transparency.js)
    @objc fileprivate func reduceTransparencyChanged(_ note: Notification) {
        DispatchQueue.main.async {
            self.bridge?.triggerWindowJSEvent(eventName: "prostretchtransparency", data: "{\"reduce\":\(UIAccessibility.isReduceTransparencyEnabled)}")
        }
    }
}

// MARK: saving exported files

extension ProStretchFolderPlugin {
    @objc func saveBegin(_ call: CAPPluginCall) {
        let name = (call.getString("name") ?? "export.wav").replacingOccurrences(of: "/", with: "_")
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("prostretch-export", isDirectory: true)
        try? saveHandle?.close()
        saveHandle = nil
        try? FileManager.default.removeItem(at: dir)          // temp files left from the previous export
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let url = dir.appendingPathComponent(name)
            FileManager.default.createFile(atPath: url.path, contents: nil)
            saveHandle = try FileHandle(forWritingTo: url)
            saveURL = url
            call.resolve()
        } catch {
            call.reject(loc("Unable to write a temporary file: %@", error.localizedDescription), "WRITE", error)
        }
    }

    @objc func saveChunk(_ call: CAPPluginCall) {
        guard let handle = saveHandle, let text = call.getString("data"), let data = Data(base64Encoded: text) else {
            call.reject(loc("No save in progress"), "STATE")
            return
        }
        do {
            try handle.write(contentsOf: data)
            call.resolve()
        } catch {
            call.reject(loc("Unable to write: %@", error.localizedDescription), "WRITE", error)
        }
    }

    /// Finished writing: show the system share sheet, where the user chooses "Save to Files" or sends it elsewhere. Cancelling also counts as a normal end (cancelled = true)
    @objc func saveEnd(_ call: CAPPluginCall) {
        guard let url = saveURL else { call.reject(loc("No save in progress"), "STATE"); return }
        try? saveHandle?.close()
        saveHandle = nil
        saveURL = nil
        DispatchQueue.main.async {
            guard let host = self.bridge?.viewController else { call.reject(loc("No window to show the dialog"), "UI"); return }
            let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
            sheet.completionWithItemsHandler = { _, completed, _, _ in call.resolve(["cancelled": !completed]) }
            if let pop = sheet.popoverPresentationController {    // iPad: the share sheet is a popover and must be told where it pops out from
                pop.sourceView = host.view
                pop.sourceRect = CGRect(x: host.view.bounds.midX, y: host.view.bounds.maxY - 80, width: 1, height: 1)
                pop.permittedArrowDirections = []
            }
            host.present(sheet, animated: true)
        }
    }
}

// MARK: diagnostic log (ProStretchLog)
extension ProStretchFolderPlugin {
    /// logAdd({ text }): the page logs a line (what step it is at, what error it hit)
    @objc func logAdd(_ call: CAPPluginCall) { ProStretchLog.add("web  " + (call.getString("text") ?? "")); call.resolve() }
    /// logRead() → { text }
    @objc func logRead(_ call: CAPPluginCall) { call.resolve(["text": ProStretchLog.read()]) }
    @objc func logClear(_ call: CAPPluginCall) { ProStretchLog.clear(); call.resolve() }
    /// logSession({ state: "start" | "hide" }): the page says so when it starts and when it leaves normally.
    /// start returns { abnormal: "page" | "app" | null, background, reason }: whether the previous run ended abnormally (see ProStretchLog)
    @objc func logSession(_ call: CAPPluginCall) {
        if call.getString("state") == "hide" { ProStretchLog.pageHidden(); call.resolve(); return }
        let r = ProStretchLog.pageStarted()
        call.resolve(["abnormal": r.kind as Any? ?? NSNull(), "background": r.background, "reason": r.reason])
    }
}

/// A record of what happened: a text file in the app's own folder (at most 256 KB; the first half is dropped when exceeded).
/// What it can know:
///   · the web process died and the page was reloaded (WebKit gives no reason; this records the clues at the time: whether it was in the background, earlier memory warnings, memory left, what the page was last doing)
///   · the app itself did not exit normally last time (killed or crashed in the foreground)
///   · exceptions the app did not catch (name, reason, call stack)
///   · system memory warnings
/// The file stays on this phone; the user views it under Settings → Diagnostic Log and decides whether to send it.
enum ProStretchLog {
    private static let lock = NSLock()
    private static let limit = 256 * 1024
    private static let runningKey = "prostretch.log.running"
    private static var pageAlive = false                 // the page said "I have started" and has not said "I am leaving" yet
    private static var inBackground = false
    private static var backgroundSince: Date?
    private static var lastMemoryWarning: Date?
    private static var appAbnormal = false               // found at this launch: the app did not exit normally last time
    private static var installed = false
    static let url: URL = {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("prostretch-log.txt")
    }()
    private static let stamp: DateFormatter = { let f = DateFormatter(); f.locale = Locale(identifier: "en_US_POSIX"); f.dateFormat = "yyyy-MM-dd HH:mm:ss.SSS"; return f }()

    static func add(_ text: String) { lock.lock(); defer { lock.unlock() }; append(text) }
    /// Writes the line; the caller holds the lock. Only calls that report failure as a Swift error are used (FileHandle's seekToEnd / write(contentsOf:), not seekToEndOfFile / write(_:)):
    /// an Objective-C exception raised in here would reach the uncaught-exception handler below with the lock still held.
    private static func append(_ text: String) {
        let line = stamp.string(from: Date()) + "  " + text.replacingOccurrences(of: "\n", with: " ⏎ ").prefix(2000) + "\n"
        guard let data = line.data(using: .utf8) else { return }
        if let h = try? FileHandle(forWritingTo: url) {
            defer { try? h.close() }
            do { try h.seekToEnd(); try h.write(contentsOf: data) } catch { return }       // disk full and the like: this line is lost, nothing else
        } else { try? data.write(to: url) }
        if let size = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? NSNumber, size.intValue > limit, let all = try? Data(contentsOf: url) {
            var keep = all.suffix(limit / 2)
            if let nl = keep.firstIndex(of: 0x0A) { keep = keep.suffix(from: keep.index(after: nl)) }       // from the start of a whole line
            try? Data(keep).write(to: url)
        }
    }
    static func read() -> String { lock.lock(); defer { lock.unlock() }; return (try? String(contentsOf: url, encoding: .utf8)) ?? "" }
    static func clear() { lock.lock(); defer { lock.unlock() }; try? FileManager.default.removeItem(at: url) }
    private static func memory() -> String { let m = os_proc_available_memory() / 1_048_576; return m > 0 ? "available memory \(m) MB" : "available memory unknown" }       // reads 0 on the simulator

    /// called once when the app starts (AppDelegate)
    static func install() {
        guard !installed else { return }
        installed = true
        let d = UserDefaults.standard
        appAbnormal = d.bool(forKey: runningKey)
        let info = Bundle.main.infoDictionary
        add("app  launch \(info?["CFBundleShortVersionString"] as? String ?? "?") (\(info?["CFBundleVersion"] as? String ?? "?")) · iOS \(UIDevice.current.systemVersion) · \(memory())")
        if appAbnormal { add("app  the app did not exit normally last time: terminated by the system in the foreground, or crashed") }
        d.set(true, forKey: runningKey)
        let nc = NotificationCenter.default
        nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil) { _ in inBackground = true; backgroundSince = Date(); d.set(false, forKey: runningKey) }
        nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: nil) { _ in inBackground = false; d.set(true, forKey: runningKey) }
        nc.addObserver(forName: UIApplication.willTerminateNotification, object: nil, queue: nil) { _ in d.set(false, forKey: runningKey); d.synchronize(); add("app  normal exit") }
        // When the user swipes up into the app switcher and swipes the app away, the app is only "inactive" at that moment; the system may not manage to send "background / terminate", or sends it before the flag is on disk,
        // and the next launch would wrongly report "did not exit normally last time". So the flag is lowered and written to disk as soon as it becomes inactive, and raised again when active.
        // (The cost: a crash exactly during that inactive moment is not reported. That case is rare, and other clues remain in the log)
        nc.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: nil) { _ in d.set(false, forKey: runningKey); d.synchronize() }
        nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil) { _ in if !inBackground { d.set(true, forKey: runningKey) } }
        nc.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: nil) { _ in lastMemoryWarning = Date(); add("app  system memory warning · \(memory())") }
        // exceptions the app did not catch: log them (the process then crashes as usual). The process is going down and the lock may never be released
        // (the thread that raised may be the one holding it), so it is waited for only briefly and the line is written either way
        NSSetUncaughtExceptionHandler { e in
            let held = ProStretchLog.lock.lock(before: Date(timeIntervalSinceNow: 0.5))
            ProStretchLog.append("app  uncaught exception \(e.name.rawValue): \(e.reason ?? "") ⏎ " + e.callStackSymbols.prefix(14).joined(separator: " ⏎ "))
            if held { ProStretchLog.lock.unlock() }
        }
    }
    static func pageHidden() { lock.lock(); pageAlive = false; lock.unlock() }
    /// The page started. Returns whether the previous run ended abnormally: kind = "page" (the web process died and the page was reloaded) / "app" (the app did not exit normally last time) / nil
    static func pageStarted() -> (kind: String?, background: Bool, reason: String) {
        lock.lock(); let was = pageAlive; pageAlive = true; let app = appAbnormal; appAbnormal = false; lock.unlock()
        if was {
            // the page started again without saying "I am leaving": the system terminated the web process and Capacitor reloaded the page
            let bg = inBackground || (backgroundSince.map { Date().timeIntervalSince($0) < 30 } ?? false)
            let warned = lastMemoryWarning.map { Date().timeIntervalSince($0) < 60 } ?? false
            let reason = bg ? "the system reclaimed the web process while the app was in the background (its normal way of freeing memory)"
                : warned ? "the system terminated the web process: low memory (a memory warning came within the minute before)"
                : "the system terminated the web process without giving a reason (most often the page exceeded its memory limit)"
            add("app  web process gone, page reloaded · \(reason) · \(memory())")
            return ("page", bg, reason)
        }
        if app { return ("app", false, "the app did not exit normally last time: terminated by the system in the foreground, or crashed") }
        return (nil, false, "")
    }
}

/// The app's main view: Capacitor's web page + registering the plugin above
class ProStretchBridgeViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(ProStretchFolderPlugin())
    }
}

// MARK: native section decoding

/// Open decoding sources and the temp files written out. Only touched on the queue (decoding happens there too: page by page in the order requested)
private enum ProStretchPcm {
    static let queue = DispatchQueue(label: "prostretch.pcm", qos: .userInitiated)
    /// Background work (reading the whole song for BPM) runs on another, low-priority queue, so it never holds up the next page of the song playing
    static let background = DispatchQueue(label: "prostretch.pcm.background", qos: .utility)
    static let filesLock = NSLock()
    static var sources: [String: ProStretchPcmSource] = [:]
    static var order: [String] = []          // order of opening: at most 4 kept (the one playing, the one just replaced, one or two being measured for BPM)
    static var files: [URL] = []             // temp files written out: useless once the page has read them; keep the last 12 and delete older ones
    static var cleaned = false
    static let dir = FileManager.default.temporaryDirectory.appendingPathComponent("prostretch-pcm", isDirectory: true)

    static func prepare() {
        if cleaned { return }
        cleaned = true
        try? FileManager.default.removeItem(at: dir)        // left over from last time
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }
    static func write(_ channels: [[Float]]) throws -> URL {
        filesLock.lock(); prepare(); filesLock.unlock()
        let url = dir.appendingPathComponent(UUID().uuidString + ".f32")
        var data = Data(capacity: channels.reduce(0) { $0 + $1.count } * MemoryLayout<Float>.size)
        for ch in channels { ch.withUnsafeBufferPointer { data.append($0) } }
        try data.write(to: url)
        filesLock.lock(); defer { filesLock.unlock() }
        files.append(url)
        while files.count > 12 { try? FileManager.default.removeItem(at: files.removeFirst()) }
        return url
    }
}

extension ProStretchFolderPlugin {
    /// Open a song for section decoding. rate = the requested sample rate (the sound card's).
    /// → { id, length (samples at rate), rate, fileRate (the file's own sample rate), frames (the file's own sample count) }
    @objc func pcmOpen(_ call: CAPPluginCall) {
        guard let str = call.getString("url"), let url = URL(string: str) else { call.reject("BAD_URL"); return }
        let rate = call.getDouble("rate") ?? 48000
        ProStretchPcm.queue.async {
            do {
                let src = try ProStretchPcmSource(url: url, outRate: rate)
                guard src.frames > 0, src.rate > 0 else { call.reject("EMPTY"); return }
                let id = UUID().uuidString
                ProStretchPcm.sources[id] = src; ProStretchPcm.order.append(id)
                while ProStretchPcm.order.count > 4 { ProStretchPcm.sources.removeValue(forKey: ProStretchPcm.order.removeFirst()) }
                call.resolve(["id": id, "length": src.length, "rate": rate, "fileRate": src.rate, "frames": Int(src.frames)])
            } catch {
                call.reject("DECODE", nil, error)             // the system cannot decode this file: the web side falls back to whole-song decoding
            }
        }
    }

    /// Read a section: count samples from sample from. native = true at the file's own sample rate (for BPM and waveforms), otherwise at the rate requested on open (for playback).
    /// background = true: not urgent (BPM), done on the low-priority queue.
    /// → { url (temp file: count 32-bit floats of the left channel, then count of the right), frames }. If the id is gone (pushed out by too many open): CLOSED
    @objc func pcmRead(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else { call.reject("BAD_ID"); return }
        let from = Int64(call.getDouble("from") ?? 0), count = Int(call.getDouble("count") ?? 0), native = call.getBool("native") ?? false
        let background = call.getBool("background") ?? false
        ProStretchPcm.queue.async {
            guard let src = ProStretchPcm.sources[id] else { call.reject("CLOSED"); return }
            guard count > 0, count <= 48000 * 600 else { call.reject("BAD_RANGE"); return }
            let work = {
                do {
                    let ch = native ? try src.native(from, from + Int64(count)) : try src.span(Int(from), Int(from) + count)
                    let url = try ProStretchPcm.write(ch)
                    call.resolve(["url": url.absoluteString, "frames": count])
                } catch {
                    call.reject("DECODE", nil, error)
                }
            }
            if background { ProStretchPcm.background.async(execute: work) } else { work() }
        }
    }

    /// Loudness for the waveform progress bar: split the whole song evenly into bins bins and compute the RMS of each of bins [from, from + count) (left / right averaged, one sample in 16,
    /// like PeakStream in player/core.js). → { rms: [count numbers] }.
    /// Computed natively, passing back only these few dozen numbers; passing the audio itself to the page to compute would move over a hundred MB per song.
    @objc func pcmPeaks(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else { call.reject("BAD_ID"); return }
        let bins = max(1, call.getInt("bins") ?? 1024), from = max(0, call.getInt("from") ?? 0), count = max(0, call.getInt("count") ?? 0)
        ProStretchPcm.queue.async {
            guard let src = ProStretchPcm.sources[id] else { call.reject("CLOSED"); return }
            ProStretchPcm.background.async {
                do {
                    // read in small pieces (at most 260,000 samples, about 6 s, at a time): for an hour-long mix one request of 64 bins = four minutes of audio,
                    // and reading it in one go would take 160 MB more and, for a few hundred ms, hold up the next page of the song playing (same file, same lock)
                    let per = Double(src.frames) / Double(bins)
                    func edge(_ i: Int) -> Int64 { Int64((Double(min(bins, i)) * per).rounded()) }
                    var out = [Double](repeating: 0, count: count)
                    var k = 0
                    while k < count {
                        let a = edge(from + k)
                        var k2 = k + 1
                        while k2 < count && edge(from + k2 + 1) - a <= 262_144 { k2 += 1 }
                        let ch = try src.native(a, max(a, edge(from + k2)))
                        let n = ch[0].count
                        for kk in k..<k2 {
                            let s0 = max(0, Int(edge(from + kk) - a)), s1 = min(n, Int(edge(from + kk + 1) - a))
                            var sum: Float = 0, m = 0, i = s0
                            while i < s1 { let v = (ch[0][i] + ch[1][i]) * 0.5; sum += v * v; m += 1; i += 16 }
                            out[kk] = m > 0 ? Double((sum / Float(m)).squareRoot()) : 0
                        }
                        k = k2
                    }
                    call.resolve(["rms": out])
                } catch {
                    call.reject("DECODE", nil, error)
                }
            }
        }
    }

    @objc func pcmClose(_ call: CAPPluginCall) {
        let id = call.getString("id") ?? ""
        ProStretchPcm.queue.async {
            ProStretchPcm.sources.removeValue(forKey: id)
            ProStretchPcm.order.removeAll { $0 == id }
            call.resolve()
        }
    }
}

// ===== ProStretchPcm: native section decoding (see pcmOpen / pcmRead in ProStretchFolderPlugin) =====

/// A "read any section" decoding source for one song: the song is never decoded whole into memory, only the sections needed.
/// The system decoder (AVAudioFile) handles MP3 / AAC / FLAC / ALAC / WAV… and can seek to any exact sample.
/// When the file's sample rate differs from the sound card's (a 44.1 kHz song, a 48 kHz card), resampling is done here: windowed sinc, each output sample looking only at nearby original samples,
/// so section-by-section results are identical to whole-song results, with no seams between sections (the system converter computes each section separately and they do not join).
final class ProStretchPcmSource {
    static let taps = 32, phases = 512
    let file: AVAudioFile
    let rate: Double            // the file's own sample rate
    let frames: Int64           // samples in the file (per channel)
    let outRate: Double         // the requested sample rate
    let fold: [[(Int, Float)]]? // surround files: how the channels fold down to left and right (see foldDown); nil = take the channels as they are
    let q: Double               // rate / outRate
    let length: Int             // samples after conversion to outRate
    private let table: [Float]  // resampling coefficient table (phases × taps); empty when no resampling is needed
    private let lock = NSLock()

    init(url: URL, outRate: Double) throws {
        file = try AVAudioFile(forReading: url)       // processingFormat: float, channels separate, at the file's own sample rate
        rate = file.processingFormat.sampleRate
        frames = file.length
        fold = Self.foldDown(file.processingFormat)
        self.outRate = outRate
        q = rate / outRate
        length = Int((Double(frames) / q).rounded(.down))
        if abs(rate - outRate) < 0.5 { table = [] } else {
            // same as sincTable in player/audio/chunked.js: Blackman window, cutoff at the lower of the two rates with a little margin, DC gain = 1
            let cut = Float(min(1.0, 1.0 / q) * 0.94), half = Float(Self.taps / 2)
            var t = [Float](repeating: 0, count: Self.phases * Self.taps)
            for p in 0..<Self.phases {
                let frac = Float(p) / Float(Self.phases); var sum: Float = 0
                for k in 0..<Self.taps {
                    let x = Float(k) - half + 1 - frac
                    let w = 0.42 + 0.5 * cos(Float.pi * x / half) + 0.08 * cos(2 * Float.pi * x / half)
                    let s: Float = x == 0 ? 1 : sin(Float.pi * cut * x) / (Float.pi * cut * x)
                    let v: Float = abs(x) >= half ? 0 : cut * s * w
                    t[p * Self.taps + k] = v; sum += v
                }
                for k in 0..<Self.taps { t[p * Self.taps + k] /= sum }
            }
            table = t
        }
    }

    /// Surround → stereo: for the left and the right side, the channels that go into it and their gains. nil = one or two channels, or a layout without
    /// a left and a right front (the first two channels are used). The fold-down is the page's (downmixGains in player/core.js): ITU-R BS.775,
    /// L′ = L + 0.7071·C + 0.7071·Ls with the LFE left out, each side divided by the sum of its coefficients so it never peaks above the loudest channel in it.
    /// Channels are found by their labels, not their position: Core Audio's order depends on the format (5.1 in WAV and FLAC is L R C LFE Ls Rs, in AAC C L R Ls Rs LFE).
    static func foldDown(_ format: AVAudioFormat) -> [[(Int, Float)]]? {
        guard format.channelCount > 2 else { return nil }
        let labels = channelLabels(format), k = Float(0.5).squareRoot()
        var left: [(Int, Float)] = [], right: [(Int, Float)] = []
        for (i, label) in labels.enumerated() where i < Int(format.channelCount) {
            switch label {
            case kAudioChannelLabel_Left: left.insert((i, 1), at: 0)
            case kAudioChannelLabel_Right: right.insert((i, 1), at: 0)
            case kAudioChannelLabel_Center: left.append((i, k)); right.append((i, k))
            case kAudioChannelLabel_LeftSurround, kAudioChannelLabel_RearSurroundLeft, kAudioChannelLabel_LeftSurroundDirect: left.append((i, k))
            case kAudioChannelLabel_RightSurround, kAudioChannelLabel_RearSurroundRight, kAudioChannelLabel_RightSurroundDirect: right.append((i, k))
            default: break      // the LFE, and channels with no place in a stereo picture
            }
        }
        guard left.first?.1 == 1, right.first?.1 == 1 else { return nil }
        return [left, right].map { side in let sum = side.reduce(Float(0)) { $0 + $1.1 }; return side.map { ($0.0, $0.1 / sum) } }
    }
    /// the label of each channel of this format, in the order the samples come in; empty when the format does not say
    static func channelLabels(_ format: AVAudioFormat) -> [AudioChannelLabel] {
        guard let layout = format.channelLayout else { return [] }
        func read(_ p: UnsafePointer<AudioChannelLayout>) -> [AudioChannelLabel] {
            let count = Int(p.pointee.mNumberChannelDescriptions)
            let first = UnsafeRawPointer(p).advanced(by: MemoryLayout<AudioChannelLayout>.offset(of: \.mChannelDescriptions)!).assumingMemoryBound(to: AudioChannelDescription.self)
            return (0..<count).map { first[$0].mChannelLabel }
        }
        let p = layout.layout
        if p.pointee.mChannelLayoutTag == kAudioChannelLayoutTag_UseChannelDescriptions { return read(p) }
        // a layout named by a tag or a bitmap: ask Core Audio to spell it out channel by channel
        let bitmap = p.pointee.mChannelLayoutTag == kAudioChannelLayoutTag_UseChannelBitmap
        let prop = bitmap ? kAudioFormatProperty_ChannelLayoutForBitmap : kAudioFormatProperty_ChannelLayoutForTag
        var spec: UInt32 = bitmap ? p.pointee.mChannelBitmap.rawValue : p.pointee.mChannelLayoutTag
        var size: UInt32 = 0
        guard AudioFormatGetPropertyInfo(prop, 4, &spec, &size) == noErr, size > 0 else { return [] }
        let mem = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioChannelLayout>.alignment)
        defer { mem.deallocate() }
        guard AudioFormatGetProperty(prop, 4, &spec, &size, mem) == noErr else { return [] }
        return read(UnsafePointer(mem.assumingMemoryBound(to: AudioChannelLayout.self)))
    }

    /// samples [from, to) at the file's own sample rate, left and right (both the same for mono songs; zero beyond both ends)
    func native(_ from: Int64, _ to: Int64) throws -> [[Float]] {
        let n = Int(max(0, to - from))
        var out = [[Float]](repeating: [Float](repeating: 0, count: n), count: 2)
        let a = max(0, from), b = min(frames, to)
        if b <= a || n == 0 { return out }
        lock.lock(); defer { lock.unlock() }
        guard let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(b - a)) else { return out }
        file.framePosition = a
        var got: Int64 = 0
        let chans = Int(file.processingFormat.channelCount)
        while got < b - a {
            buf.frameLength = 0
            // The file is shorter than its header claims (seen with FLAC: a couple of thousand samples missing): reading past the real end
            // throws "end of file" instead of returning nothing. That is the song's end, not a failure: leave zeros after it.
            do { try file.read(into: buf, frameCount: AVAudioFrameCount(b - a - got)) }
            catch let err as NSError where err.domain == NSOSStatusErrorDomain && err.code == Int(kAudioFileEndOfFileError) { break }
            let m = Int(buf.frameLength)
            if m == 0 { break }
            guard let data = buf.floatChannelData else { break }
            let at = Int(a - from + got)
            if let fold {
                // surround: each side is the weighted sum of the channels that go into it (see foldDown)
                for (c, terms) in fold.enumerated() {
                    out[c].withUnsafeMutableBufferPointer { dst in
                        for (ch, gain) in terms { var g = gain; vDSP_vsma(data[ch], 1, &g, dst.baseAddress! + at, 1, dst.baseAddress! + at, 1, vDSP_Length(m)) }
                    }
                }
            } else {
                for c in 0..<2 {
                    let src = data[min(c, chans - 1)]
                    out[c].withUnsafeMutableBufferPointer { dst in (dst.baseAddress! + at).update(from: src, count: m) }
                }
            }
            got += Int64(m)
        }
        return out
    }

    /// samples [n0, n1) at the requested sample rate, left and right
    func span(_ n0: Int, _ n1: Int) throws -> [[Float]] {
        let n = max(0, n1 - n0)
        if table.isEmpty { return try native(Int64(n0), Int64(n1)) }
        let half = Self.taps / 2
        let s0 = Int64((Double(n0) * q).rounded(.down)) - Int64(half), s1 = Int64((Double(n1) * q).rounded(.up)) + Int64(half) + 1
        let src = try native(s0, s1)
        var out = [[Float]](repeating: [Float](repeating: 0, count: n), count: 2)
        table.withUnsafeBufferPointer { tb in
            for c in 0..<2 {
                src[c].withUnsafeBufferPointer { sp in
                    out[c].withUnsafeMutableBufferPointer { op in
                        for j in 0..<n {
                            let x = Double(n0 + j) * q, i = x.rounded(.down)
                            let p = min(Self.phases - 1, Int(((x - i) * Double(Self.phases)).rounded()))
                            let base = Int(Int64(i) - s0) - half + 1
                            var acc: Float = 0
                            vDSP_dotpr(sp.baseAddress! + base, 1, tb.baseAddress! + p * Self.taps, 1, &acc, vDSP_Length(Self.taps))
                            op[j] = acc
                        }
                    }
                }
            }
        }
        return out
    }
}
// ===== end of ProStretchPcm =====
