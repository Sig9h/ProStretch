# iOS UI tests (XCUITest)

These tests drive the real iOS app the way a person does: they tap, long-press and drag the page inside its WKWebView, open the system file picker, and switch between light and dark. Every step saves a screenshot in the test result. They run on a simulator or on a connected iPhone.

The tests are the `AppUITests` target of `app/ios/App/App.xcodeproj`, with its own shared scheme `AppUITests`. The sources are in `app/ios/App/AppUITests/`. The `App` scheme builds and runs the app and has no tests, because the UI tests reset the app's data (see below). Start a test run only from the `AppUITests` scheme.

## What they cover

| Test | What it does, and what it checks on screen |
|---|---|
| `LibraryTests.testFirstLaunchListsTheBundledSongs` | First launch: the bundled Songs folder is open and lists its songs, the bar says Not Playing, and the knobs read ×1.00 / 0 semitones. |
| `LibraryTests.testTappingASongPlaysIt` | Tap a song: its row is marked as playing, with its BPM measured. Expand and collapse the list. |
| `PlaybackTests.testPlayPausePreviousNext` | Pause stops the position and Play moves it on. Previous after a few seconds goes back to the start. Next from the last song (Repeat All) plays the first song of the list from its start. |
| `PlaybackTests.testTempoAndPitchKnobs` | Drag the tempo knob right (faster), then double-tap it (back to ×1.00). Drag the pitch knob up (+ semitones), then tap it for its menu and choose Reset. |
| `SettingsTests.testEverySettingsPage` | Opens each Settings page (Speed & Pitch, Metronome, Equalizer, Compressor, Models, Diagnostic Log, Open Source Licenses), checks its title, and goes back. |
| `SettingsTests.testProcessSingleSongWithNothingPlayingLoadsNothing` | Settings › Open a Single Song to Process… › system picker › On My iPhone › ProStretch › Songs › a song. The app asks Export or Separate & Export. Separate & Export opens the separation panel. After Cancel the list is the same and nothing is loaded. |
| `SettingsTests.testProcessSingleSongKeepsTheSongPlaying` | The same, with a song loaded and paused, choosing Export. The export panel opens. After Cancel the list, the song and its position are unchanged and it is still paused. |
| `SongPanelTests.testRowMenu` | Long-press a song: its menu. Adjust BPM (Tap Tempo, the BPM field), Back. Adjust Beat (Set Downbeat Here, 4/4), Back. Tap outside to close it. |
| `SongPanelTests.testExportPanelPreviewAndCancel` | Long-press › Export…: the panel. Preview turns into Stop Preview and back. Cancel closes it without exporting. |
| `SongPanelTests.testSeparateAndExportWithSeparationFaked` | Long-press › Separate & Export…: the model and the four stems, all chosen. Untick and tick Vocals. Separate shows the stand-in run counting up. Cancel stops it ("Cancelled"), and a second Cancel closes the panel. |
| `AppearanceTests.testLightAndDarkAppearance` | System light, then system dark: the page follows (measured on the screenshot's background). Settings › Theme Light under a dark system, Dark under a light one, then Auto. |
| `AccessibilityTests.testEveryControlHasAName` | On the first launch, the main screen, Settings, the song menu, the export panel and the separation panel, every button, slider, switch and field of the page has an accessible name. |

The separation result (stems, export of stems) is not reached. With `?fakesep=1` the page only animates the progress bar and then opens stems separated earlier. A fresh install has none, so the run ends with "Separation failed". The test therefore stops at the running stage. The browser end-to-end tests (`test/player/e2e/07-stems.spec.mjs`) cover the result, because they write stems straight into the page's storage.

## Muted, model-free, from a first launch

The tests start the app with two launch arguments. `app/ios/App/App/UITestHooks.swift` reads them in Debug builds only; a Release build ignores them.

- `-UITestMode` adds `?mute=1&fakesep=1` to the page's URL before any page script runs. This is a user script added where Capacitor creates the web view. The page then sends no sound to the speakers, and Separate runs no model. When the page reports itself muted with separation faked, the web view's accessibility identifier becomes `prostretch-muted`. Every test waits for it and fails before its first tap if it doesn't appear.
- `-UITestReset` makes the launch a first launch. Before the app starts it erases:
  - the app's settings and remembered folder (UserDefaults);
  - the page's storage (localStorage, IndexedDB, caches);
  - the diagnostic log;
  - the library file (`.prostretch.json`, analysis results and per-song settings) of the app's Documents folder and of each folder directly inside it, so every song is analysed again.

  The bundled songs already in Documents › Songs stay: deleting and copying them again on every launch confuses the Files index the file picker reads.

The tests also pin the page language to English (`-AppleLanguages (en)`) and start in portrait with the light appearance.

The app installs its bundled separation model at every launch of a test, because the page's record of it is erased each time. That copies and compiles the Core ML model but never runs it. A build without the model (`--models=none`) skips this, but then the separation panel has no model and its test fails.

## Run on a simulator

Build the web page into the app first. The tests run whatever is in `app/ios/App/App/public`:

```bash
(cd app && node scripts/build-web.mjs --models=ios && npx cap copy ios)
```

Use a simulator of its own, because the tests erase the app's data on it:

```bash
xcrun simctl create "ProStretch UI Tests" com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro com.apple.CoreSimulator.SimRuntime.iOS-26-5
```

Then run all the tests. Run nothing else on the simulators at the same time: a busy simulator makes the waits time out.

```bash
xcodebuild test -project app/ios/App/App.xcodeproj -scheme AppUITests -destination 'platform=iOS Simulator,name=ProStretch UI Tests' -resultBundlePath ~/Downloads/prostretch-ui-tests.xcresult
```

To run one class or one test, add `-only-testing:AppUITests/SettingsTests` or `-only-testing:AppUITests/SettingsTests/testEverySettingsPage`. The result bundle must not exist yet. Open it in Xcode to step through the screenshots, or export them:

```bash
xcrun xcresulttool export attachments --path ~/Downloads/prostretch-ui-tests.xcresult --output-path ~/Downloads/prostretch-ui-tests
```

The screenshots are named `<step number> <step>`, and `manifest.json` maps them to the tests. On a failure the test also saves a "failed" screenshot and prints the whole accessibility tree to the log under `UI TREE AT FAILURE`.

The whole suite takes about 7 minutes on an iPhone 17 Pro simulator with iOS 26.5, and about 10 with iOS 27.2.

### Simulator traps

- **A newly created or erased simulator ignores appearance changes** until it has been shut down and booted once. Until then the appearance test fails with a light page under a "dark" system. Run `xcrun simctl shutdown <udid> && xcrun simctl boot <udid>` once after `simctl create` or `simctl erase`.
- **The iOS 27.2 simulator's Files lists every folder inside an app's Documents as empty.** "On My iPhone › ProStretch" says "1 item" but opens as "Folder is Empty", even for a file copied in from the Mac. The two "Open a Single Song to Process…" tests detect this and are skipped there. They pass on iOS 26.5. Whether a real iPhone on iOS 27.2 does the same needs checking by hand: Files › On My iPhone › ProStretch should show Songs, the folder the app opens on first launch.
- The file picker opens where it was last (Recents, a place or a folder). `FilePicker.swift` walks the path from wherever it starts.

## Run on a connected iPhone

What you need:
- Your own signing team. The project has none set; pass yours on the command line, so nothing in the project changes. In Xcode it's under Settings › Accounts, or on developer.apple.com as the Team ID.
- The iPhone connected by cable (or paired over the network), unlocked, and trusting this Mac.
- Developer Mode on (Settings › Privacy & Security › Developer Mode).
- Settings › Developer › Enable UI Automation on.
- Keep the screen awake while the tests run.

Find the device's identifier:

```bash
xcrun devicectl list devices
```

Then build the web page into the app as for the simulator, and run:

```bash
xcodebuild test -project app/ios/App/App.xcodeproj -scheme AppUITests -destination 'platform=iOS,id=<device identifier>' -allowProvisioningUpdates DEVELOPMENT_TEAM=<your team ID> -resultBundlePath ~/Downloads/prostretch-ui-tests-device.xcresult
```

`-allowProvisioningUpdates` lets Xcode make the development profiles for the app (`studio.stretch.prostretch`) and the test runner (`studio.stretch.prostretch.uitests.xctrunner`).

**The tests replace the ProStretch app on the iPhone with this Debug build and erase its data:** settings, the remembered folder, the analysis cache, separated stems, the diagnostic log, and the `.prostretch.json` library files inside On My iPhone › ProStretch. Songs in your folders, and the songs in On My iPhone › ProStretch, are not touched. Use a test device, or expect to choose your folder again afterwards.

The page is muted, so the run is silent. Haptics still play.

## What needs a real device, and by hand

The simulator can't produce these, and the tests don't attempt them:

- **Interruption by another app's audio**, such as a video in another app or in the browser, a phone or video call, an alarm or the voice assistant. The app's session mixes with others, so another app's video interrupts only WebKit's session. The app has to notice the other audio ending and resume. Check that music stops and comes back on its own about 2 seconds after the other app goes quiet. This needs ears, because the tests run muted.
- **Lock screen and Control Center transport.** The simulator shows no now-playing controls for the page's Media Session. On a device, check the title, artwork, elapsed time at a changed tempo, and play / pause / next / previous from the lock screen and from Control Center (swipe down from the top-right corner, which is SpringBoard's UI, `com.apple.springboard`). Check the same with headphone and AirPods buttons.
- **Audio routes:** Bluetooth headphones and AirPods connecting and disconnecting (playback should pause when they're taken away), wired headphones, AirPlay, and CarPlay if available.
- **Background playback** with the screen locked for several minutes, the silent switch (playback must ignore it), and sound quality through the speaker.
- **The system ending the page or the app** under memory pressure, and the recovery afterwards (see the player README, "Memory, decoding and recovery").
- **Real stem separation:** its speed on the Neural Engine, keeping the screen awake, and the result stage.
- **Folders in iCloud Drive** and other file providers in the folder picker.
