// AppDelegate.swift — at app start-up: set up the audio session and install the diagnostic log; the window is handled by SceneDelegate.
import UIKit
import Capacitor
import AVFoundation

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        UITestHooks.prepare()          // UI tests only (Debug builds): -UITestReset starts from a first launch (see UITestHooks.swift)
        // The app's own audio session: only used for the "keep-alive" silence (see ProStretchFolderPlugin.setKeepAlive); songs are played by the web page (WebKit) in its own session.
        // It must "mix with others" (mixWithOthers): otherwise, as soon as the app activates its session, it interrupts the page's sound as "someone else";
        // on real devices that shows as the sound card stuck in interrupted after a song change, silent for a long time until the progress bar is dragged, and 0.8 s spent reactivating on every song change.
        // (The silent switch and background playback are governed by the page's session and are not affected here.)
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [.mixWithOthers])
        ProStretchLog.install()        // diagnostic log: uncaught exceptions, memory warnings, whether the last run exited abnormally (see ProStretchLog in ProStretchFolderPlugin.swift)
        return true
    }

    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration",
                                          sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}
