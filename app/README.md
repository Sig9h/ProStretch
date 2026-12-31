# ProStretch — iOS / Android App

The native app is a Capacitor shell around the web player in `../player`. The UI, audio engine, BPM analysis and waveform are the same code that runs in the browser. The shell adds what a web page can't do inside an app: picking and remembering a folder, decoding songs page by page, running stem-separation models natively, system haptics, background playback and the system's now-playing controls.

## Build

Requirements: Node 22, Xcode 27 (iOS), JDK 21 and the Android SDK (Android). Gradle downloads ONNX Runtime from Maven Central on the first Android build.

The iOS app runs on iOS 16.4 and later. That is where WebKit has WebAssembly SIMD (the stretching engine; without it a slower JS build runs), `color-mix()` and `@property` (tint fills, outlines and the glass colours), and the bundled Core ML separation model targets iOS 16.

```bash
cd app
npm install
npm run sync          # copies ../player (and both copies of the model) into www/ and syncs both native projects
```

- **iOS:** `npm run ios` opens Xcode; pick a simulator or a device and press Run. A real device needs your signing team set in Xcode (Signing & Capabilities).
- **Android:** `npm run android` opens Android Studio, or build from the command line:
  ```bash
  npm run sync:android                      # packs only the Android copy of the model
  cd android && ./gradlew assembleDebug    # → app/build/outputs/apk/debug/app-debug.apk
  ```
  With Homebrew's JDK and SDK: `export JAVA_HOME=/opt/homebrew/opt/openjdk@21 ANDROID_HOME=/opt/homebrew/share/android-commandlinetools`, and `android/local.properties` holds `sdk.dir`.

After changing anything in `../player`, run `npm run sync` again (or `node scripts/build-web.mjs && npx cap copy`).

**Release packages.**
- Locally, `./gradlew assembleRelease` signs the APK when `ANDROID_KEYSTORE_FILE`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD` are set in the environment, and makes an unsigned one otherwise. `APP_VERSION` and `APP_BUILD` in the environment replace the version name and code (1.0 and 1 without them).
- On GitHub, pushing a tag named `v*` runs [`.github/workflows/release.yml`](../.github/workflows/release.yml). It builds an `.apk` and an unsigned `.ipa` (`xcodebuild … CODE_SIGNING_ALLOWED=NO`, for tools that sign on the way to a device), each with and without the model, and attaches them to a release. The `.apk` is signed with the keystore in the repository's secrets, or, without one, with a key made for that one build (such a package can't be installed over an earlier one). A tag of the form `v1.2.3` also becomes the version inside the apps. The file's header lists the secrets it reads.

**Build variants** (`scripts/build-web.mjs`):
- `--debug`: the app starts muted, with a debug panel at the top (audio engine state, playback position, track count, last errors). Use the normal build for anything you keep.
- `--models=ios|android|all|none`: which copies of the model in `../models` (SCNet-Tran) go into the package: the Core ML package for iOS, the `.onnx` for Android, both (the default) or none. `npm run ios` and `npm run android` pack only their own copy. The app installs the bundled model at first start. The model files are not in the repository: run `sh ../models/get-model.sh` once to download and convert them ([models/README.md](../models/README.md)); when one is absent the package is built without a model and the build says so.
- `--site`: for publishing the page as a web site. The site's own address shows the player (the page is written to `www/index.html` with a `<base>` into `player/`) where the app's build has a redirect to `player/`; `player/index.html` in turn sends the browser to the top, so the address never shows it. The GitHub Pages workflow builds this way.

## What's in here

| Path | What it is |
|---|---|
| `scripts/build-web.mjs` | Copies `player/index.html` and everything it references (JS imports, workers, the audio worklet, the wasm engine, CSS images, the ONNX Runtime web files) into `www/`, keeping the folder layout so the player's relative paths work. Writes the build time and app version into the page. Packs the model from `../models` into `www/models/` and names it in the page (`<meta name="app-models">`). |
| `scripts/icons.sh` | Renders the Android splash screens from `resources/splash.svg` (needs `rsvg-convert`). |
| `resources/ProStretch.icon` | The iOS app icon in Icon Composer's layered format: a flat white note (`note.svg`) over an aurora background (`aurora-light.png`, and `aurora-dark.png` for the dark appearance). The system adds the Liquid Glass highlights, refraction and shadow, and draws the tinted and clear appearances. In the light appearance a soft dark halo in the note's shape (`note-halo.png`) sits between the two, so the white note stays visible on the light background. The Xcode project references the icon directly (`ASSETCATALOG_COMPILER_APPICON_NAME = ProStretch`). |
| `resources/render-logo.mjs` | Renders the two background layers and the halo with the player's real wave shader (`player/widgets/glow.js`, adapted from the wave demo in aaaa-zhen's [glsl-playground](https://github.com/aaaa-zhen/glsl-playground) (MIT), which aaaa-zhen presents as a recreation of an animation in Apple's iOS; see [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)), the Android icons (adaptive background + note foreground + monochrome, plus square and round icons for launchers without adaptive icons), and previews of all six iOS appearances (`logo-preview-*.png`, via Icon Composer's `ictool`). Needs the headless Chrome used by the end-to-end tests. |
| `resources/splash.svg` | Android splash artwork (iOS launches on a plain background that follows the system appearance). |
| `ios/App/App/ProStretchFolderPlugin.swift` | iOS plugin `ProStretchFolder`: folders, single songs, the library file, range reads, the bundled songs, keep-alive audio, haptics, safe area, appearance, Reduce Transparency, saving exports, the diagnostic log, and native paged decoding (`ProStretchPcm`, `ProStretchPcmSource`). Also `ProStretchBridgeViewController`, which registers it. |
| `ios/App/App/ProStretchStems.swift`, `ProStretchStemsCore.swift` | Stem separation on iOS with Core ML: model installation (from the package or a download) and compilation, decoding, STFT / iSTFT, chunk overlap-add. |
| `android/app/src/main/java/studio/stretch/prostretch/` | Android: `ProStretchFolderPlugin` (same plugin name and shared methods; `pickFiles`, `reduceTransparency` and `setPlaying` are iOS-only, `nowPlaying`, `nowPlayingStop`, `sessionPut` and `sessionTake` Android-only), `ProStretchPcm` (paged decoding), `ProStretchStems` (stem separation with ONNX Runtime), `ProStretchMediaService` (notification and lock-screen controls), `ProStretchLog` (diagnostic log). |
| `ios/App/AppUITests/`, `ios/App/App/UITestHooks.swift` | The iOS UI tests (XCUITest) and the launch arguments the app honours for them; see [`test/player/ios-ui/README.md`](../test/player/ios-ui/README.md). |
| `ios/App/App/en.lproj/`, `zh-Hans.lproj/` | iOS texts shown by the system or the plugin: `Localizable.strings` (plugin messages, English text as the key) and `InfoPlist.strings`. |
| `android/app/src/main/res/values/strings.xml`, `values-zh/strings.xml` | Android texts: the playback notification and the plugin messages, English and Chinese. |
| `capacitor.config.json` | App id `studio.stretch.prostretch`, name, WebView settings. |

## How the pieces fit

- **Folder picking:** `player/library/sources.js` asks `player/platform/native.js` when it runs inside the app. The native plugin shows the system folder picker, lists the audio files (name, relative path, size, modified time) and remembers the folder, so the start screen offers "open last folder" on the next launch. On iOS, `pickFiles` opens single songs without changing the remembered folder (Android uses the page's file input).
  - iOS: `UIDocumentPickerViewController` for folders; the bookmark lives in `UserDefaults`. The app's own Documents folder appears in Files as "On My iPhone › ProStretch" (file sharing is on), so songs can be copied in from a Mac via Finder.
  - Android: `ACTION_OPEN_DOCUMENT_TREE` with a persisted read and write permission; listing uses `DocumentsContract` queries.
- **Reading the folder again:** `rescanFolder` lists the open folder once more without switching to it (its token stays valid); the page calls it when the app comes back to the front, to pick up added and removed songs.
- **Library file in the folder:** `readLibrary` / `writeLibrary` read and replace a hidden `.prostretch.json` at the root of the open folder. It holds analysis results and per-song settings, so they move with the folder (see `player/library/folder-db.js` and the player README).
  - Every folder open returns a `token`; reads and writes carry it, and a request for a folder that has since been switched is refused (`STALE`).
  - iOS writes atomically through `NSFileCoordinator`, so iCloud folders are coordinated. Android finds or creates the document with `DocumentsContract` and truncates it. A folder without write permission fails with `DENIED`; picking it again grants it.
- **Missing last folder:** `lastFolderName` returns `{ name, exists, remembered }` and `reopenFolder` fails with `GONE` when the remembered folder is not there any more, so the start screen can say which folder is missing.
- **Reading songs:** each song becomes a `NativeFile` that looks like a browser `File`. The page reads it with `fetch()`, never as base64 over the bridge:
  - iOS uses Capacitor's file URL (`capacitor://localhost/_capacitor_file_/…`).
  - Android uses `https://localhost/_prostretch_doc/?u=<content uri>`, served by the plugin straight from `ContentResolver`, with Range support for tag reading. (Capacitor's own `_capacitor_content_` path decodes the encoded `/` in storage-framework document IDs and can't read them.)
  - If a URL fails, it falls back to the plugin's `readRange` (base64; slower but always works).
- **Paged decoding:** on iOS songs are not decoded whole, and on Android long files (lossy over 24 MB, FLAC / WAV / AIFF over 120 MB) aren't either. `pcmOpen` / `pcmRead` / `pcmClose` decode only the page being played (iOS: `AVAudioFile`; Android: `MediaExtractor` + `MediaCodec`) and hand it to the page as planar float32 by URL. BPM analysis and the waveform read the same way, on a separate reader. Other Android songs, and files the system can't decode, are decoded whole in the page. Surround files are folded down to stereo by the native decoder, with the same ITU-R BS.775 weights as in the page (`downmixGains` in `player/core.js`). Details and memory numbers are in the player README ("Memory, decoding and recovery").
- **Stem separation:** the page sends the model, the song and the codec layout; native code runs the model and returns finished 16-bit blocks by URL (`stemsRun` / `stemsPoll` / `stemsDrop`). iOS uses the model's Core ML copy; Android runs the same `.onnx` as the browser through ONNX Runtime. See the player README ("Stem separation").
- **Haptics:** `player/platform/haptics.js` decides which kind to play (following Apple's HIG; see the player README) and calls the plugin's `haptic({ kind, intensity })`. iOS plays `UISelectionFeedbackGenerator`, `UIImpactFeedbackGenerator` (light / medium / heavy / rigid / soft, with intensity) or `UINotificationFeedbackGenerator`. Android maps each kind to the nearest `HapticFeedbackConstants` value and plays it on the WebView.
- **Background audio:**
  - iOS: `UIBackgroundModes: audio` and a `.playback` session that mixes with others (set in `AppDelegate`), so playback continues on the lock screen and ignores the silent switch. The page's sound is played by WebKit in a separate process; while music plays, `setPlaying` also runs an `AVAudioEngine` that outputs pure silence inside the app's own process, so the system sees the app itself as playing audio. Interruptions (calls, alarms) and unplugged headphones reach the page as `prostretchaudio` events.
  - Android: `ProStretchMediaService` is a foreground service of type `mediaPlayback` while a song is loaded.
- **Lock screen and notification:**
  - iOS: the page's Media Session (`player/platform/media-controls.js`), which WebKit passes to the system: title, artist, the cover as a `data:` URL (the system can't fetch `blob:` URLs), and `setPositionState` with duration, position and the tempo multiplier as the playback rate. A silent `<audio>` element plays alongside the music, because systems only offer transport controls for a playing media element, not for Web Audio. It is as long as the song and follows its position and rate, because iOS reads the lock-screen position from the element. WebKit registers its own now-playing entry for the app, so the native `MPNowPlayingInfoCenter` is not used.
  - Android: the WebView doesn't report the page's Media Session, so the page sends the same information to the plugin's `nowPlaying`, and `ProStretchMediaService` publishes it with a system `MediaSession` and a media-style notification. Buttons, headset keys and seeking reach the page as `prostretchmedia` events.
- **Diagnostic log:** both platforms keep a small log file in the app's own storage (web process killed, app crashes, what the page was doing at the time), written in English whatever the interface language. The user can view, save or clear it under Settings → Diagnostic Log; it never leaves the device on its own.
- **Languages:** native messages (plugin errors that reach the page's status line, the Android playback notification) are English, translated by the platform: iOS `en.lproj` / `zh-Hans.lproj` (`Localizable.strings`, `InfoPlist.strings`), Android `res/values` / `res/values-zh`. They follow the system language; `player/platform/i18n.js` also translates them, so the page's own language setting wins where it differs.
- **Liquid glass:** inside the iOS app the page runs in WebKit, so it uses the CSS glass (blur, tint, rim light). Android's WebView is Chromium and gets the full refraction.
- **Reduce Transparency (iOS):** WebKit has no `prefers-reduced-transparency` media query, so the plugin's `reduceTransparency()` returns `UIAccessibility.isReduceTransparencyEnabled`, and changes (`reduceTransparencyStatusDidChangeNotification`) reach the page as `prostretchtransparency` window events. The page then draws the glass opaque, as Chromium does with the media query (`player/platform/transparency.js`; see the player README).

## Checked

In the iOS simulator (iPhone 18 Pro) and the Android emulator (Pixel 7 profile, arm64):
- a fresh checkout builds on both platforms (`npm install`, `npm run sync`, Xcode simulator build, `./gradlew assembleDebug`) and the app starts;
- the system folder picker opens, songs are listed with embedded covers and analysed; after relaunching, "open last folder" reopens the folder and uses the stored analysis;
- playback runs (48 kHz, worklet and wasm engine loaded) and keeps going with the app in the background;
- the glass renders: CSS glass on iOS, refraction on Android;
- iOS Reduce Transparency, in light and dark: switching it in Settings, or while the app stays in front, turns the glass opaque and back without a restart, and a launch with it on shows no see-through frame;
- iOS lock screen: WebKit reports the title, artist, duration, an advancing position and the playing state. The simulator's lock-screen card draws no cover, times or buttons, so those are not verified.

## App Review

Reviewers test on a device with no songs of their own. The app ships a few songs (`player/samples/`):
- On iOS, the first launch copies them into **On My iPhone › ProStretch › Songs** and opens that folder (`installSongs` in `ProStretchFolderPlugin.swift`), so the app starts with a list of songs. The folder is an ordinary one: **Choose Folder** can open it again later, and songs added to it in Files appear in the app.
- On Android the system picker cannot see the app's own storage, so **Try Sample Songs** on the empty screen loads them instead.

Notes for App Store Connect (App Review Information › Notes):

> ProStretch plays the user's own audio files. The app opens with a few songs already listed (the folder On My iPhone › ProStretch › Songs, which "Choose Folder" can also open); tap one to play. The songs are by the developer and friends, included with permission. Drag the speed and pitch controls to change tempo and key independently; tap the song title for the detail view (loops, beat grid). No account and no network access are needed.

## Known limits

- **Real devices:** background playback over long sessions, lock-screen buttons and cover, and haptics are verified only in the simulator and the emulator, which are more lenient than real devices.
- **Android edge-to-edge:** with WebView 140 or newer the page draws under the status and navigation bars (`viewport-fit=cover` and `env(safe-area-inset-*)`). Older WebViews get plain bands above and below the page instead.
- **Swift packages behind a proxy:** if Xcode can't download Capacitor's binary frameworks, download the two zips named in Capacitor's `Package.swift` and put them in `~/Library/Caches/org.swift.swiftpm/artifacts/`; SwiftPM still verifies their checksums.
- **Signing:** the project carries no team or keystore; set your own team in Xcode (Signing & Capabilities) to run on a device or archive, and your own keystore for an Android release build.
