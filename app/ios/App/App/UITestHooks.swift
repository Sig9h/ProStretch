// UITestHooks.swift — what the UI tests (AppUITests) ask of the app through launch arguments. Only Debug builds read them; in a Release build both functions do the ordinary thing.
//   -UITestMode   the page starts with ?mute=1&fakesep=1 in its URL: no sound reaches the speakers, and "Separate" runs no model (an eight-second stand-in, see stem-sheet.js);
//                 the web view's accessibility identifier becomes "prostretch-muted" once the page confirms both
//   -UITestReset  before anything starts, forget what the app has stored (settings, the remembered folder, the page's storage, the diagnostic log, and the library files
//                 the page wrote into the folders in the app's Documents: analysis results and per-song settings), so the launch is a first launch and every song is analysed again.
//                 The bundled songs already copied into Documents stay (deleting and copying them again on every launch confuses the Files index the file picker reads);
//                 the first-launch install still runs, skips files that are there and opens the Songs folder. Installed separation models stay too (the tests run no model)
// The page reads its URL as usual; nothing in player/ knows about these tests.
import UIKit
import WebKit
import Capacitor

enum UITestHooks {
    /// AppDelegate calls this first, before the diagnostic log reads its "did the last run end normally" flag (a test run ends by killing the app)
    static func prepare() {
        #if DEBUG
        guard ProcessInfo.processInfo.arguments.contains("-UITestReset") else { return }
        if let id = Bundle.main.bundleIdentifier { UserDefaults.standard.removePersistentDomain(forName: id) }
        let fm = FileManager.default
        if let support = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first { try? fm.removeItem(at: support.appendingPathComponent("prostretch-log.txt")) }
        // the library file of every folder a test can open inside the app's own Documents (Documents itself and the folders in it, Songs among them); the songs next to it stay
        if let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first {
            let folders = ((try? fm.contentsOfDirectory(at: docs, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles])) ?? []).filter { (try? $0.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory == true }
            for folder in [docs] + folders { try? fm.removeItem(at: folder.appendingPathComponent(ProStretchFolderPlugin.libraryFile)) }
        }
        // the page's localStorage, IndexedDB and caches; no web view exists yet, so waiting here holds up nothing
        var done = false
        WKWebsiteDataStore.default().removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) { done = true }
        let until = Date(timeIntervalSinceNow: 10)
        while !done && Date() < until { RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.05)) }
        #endif
    }

    /// SceneDelegate's root view: the app's own bridge, or with -UITestMode one whose page starts muted and with separation faked
    static func makeBridge() -> ProStretchBridgeViewController {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-UITestMode") { return UITestBridgeViewController() }
        #endif
        return ProStretchBridgeViewController()
    }
}

#if DEBUG
/// Adds mute=1 and fakesep=1 to the query of every page the web view opens, before the page's own scripts run (the start page redirects to player/index.html, which gets them too).
/// Once the page has started and reports itself muted with separation faked, the web view's accessibility identifier says so ("prostretch-muted"): the tests wait for it before touching anything.
final class UITestBridgeViewController: ProStretchBridgeViewController {
    static let confirmed = "prostretch-muted"
    private var probe: Timer?

    // added where the web view is made: Capacitor replaces the configuration's content controller after webViewConfiguration(for:), so a script added there is lost
    override func webView(with frame: CGRect, configuration: WKWebViewConfiguration) -> WKWebView {
        let js = "(function(){var q=new URLSearchParams(location.search);q.set('mute','1');q.set('fakesep','1');history.replaceState(history.state,'',location.pathname+'?'+q+location.hash);})();"
        configuration.userContentController.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        return super.webView(with: frame, configuration: configuration)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        probe?.invalidate()
        probe = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            guard let web = self?.webView else { return }
            web.evaluateJavaScript("window.__playerMuted === true && globalThis.__playerFakeSep === true") { result, _ in
                web.accessibilityIdentifier = (result as? Bool) == true ? Self.confirmed : nil      // checked again every half second: a reloaded page has to confirm again
            }
        }
    }
}
#endif
