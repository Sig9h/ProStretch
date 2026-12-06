<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/banner-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/banner-light.webp">
    <img src="docs/images/banner-light.webp" width="100%" alt="The ProStretch app icon, a white music note on glass, on a flowing wave of light">
  </picture>
</p>

<h1 align="center">ProStretch</h1>

<p align="center">
  <b>Change the tempo and pitch of your own songs separately, play a whole folder at one BPM, and keep voices sounding natural.</b><br>
  A music player for the browser, iPhone and Android, with its own time-stretch engine in WebAssembly and JavaScript.
</p>

<p align="center">
  <a href="#get-started"><img alt="Platforms: Web, iOS 16.4+, Android 7+" src="https://img.shields.io/badge/platforms-Web%20%C2%B7%20iOS%2016.4%2B%20%C2%B7%20Android%207%2B-0A84FF?style=flat-square"></a>
  <a href="#how-it-works"><img alt="Engine: WebAssembly SIMD with a JavaScript fallback" src="https://img.shields.io/badge/engine-WebAssembly%20SIMD%20%2B%20JS-0A84FF?style=flat-square&logo=webassembly&logoColor=white"></a>
  <a href="#stem-separation"><img alt="Stem separation: on your device" src="https://img.shields.io/badge/stems-on%20your%20device-0A84FF?style=flat-square&logo=onnx&logoColor=white"></a>
  <a href="LICENSE"><img alt="License: MPL-2.0" src="https://img.shields.io/badge/license-MPL--2.0-34C759?style=flat-square"></a>
</p>

<p align="center">
  <a href="https://ps.sig9h.net/"><img alt="Open the web player" src="https://img.shields.io/badge/%E2%96%B6%20Open%20the%20web%20player-0A84FF?style=for-the-badge"></a>
</p>

<p align="center">
  <a href="#get-started"><b>Get started</b></a> ·
  <a href="#features">Features</a> ·
  <a href="#known-limitations">Limitations</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="app/README.md">iOS &amp; Android app</a> ·
  <a href="engine/README.md">Engine</a>
</p>

<p align="center">
  <img src="docs/images/screen-library.webp" width="23%" alt="Library in dark mode: a song playing at 150 BPM, the color wave reacting to the music, and the song list with each song's BPM">
  <img src="docs/images/screen-detail.webp" width="23%" alt="Song details in light mode: the waveform with beat marks and a saved 16-beat A–B loop">
  <img src="docs/images/screen-settings.webp" width="23%" alt="Settings in dark mode: Speed & Pitch, Metronome, Equalizer, Compressor, Normalize Volume, Balance and Models, above the Sync BPM card with the formant control">
  <img src="docs/images/screen-stems.webp" width="23%" alt="Separate and Export in light mode: vocals, drums, bass and other stems with their own waveforms, solo and mute, and overall speed, pitch and formant">
</p>

ProStretch plays the music you already have, from a folder on your phone or computer.
Slow a song down to learn it, speed a playlist up for a workout, or move a song into another key.
The web player runs in your browser at **[ps.sig9h.net](https://ps.sig9h.net/)** (published from `main`; your songs stay on your device), and each [release](../../releases/latest) has an Android `.apk` and an unsigned iOS `.ipa`. [Get started](#get-started) shows how to run it from the source or build the app yourself.

## Highlights

- **Tempo and pitch, separately.** Speed from ×0.15 to ×4 and pitch up to ±24 semitones, changed live while the music plays.
- **One BPM for the whole folder.** Each song is analyzed for tempo, beat grid, downbeat and time signature. Turn on *Sync BPM* and every song with a known tempo plays at your target; a song far from it is matched at half or double time instead.
- **Voices stay natural.** Formants are the resonances that give a voice its character. Turn on the formant switch and they stay in place when you change the pitch, so a transposed singer doesn't turn into a chipmunk; you can also move them on their own.
- **Stems on your device.** Split a song into separate vocal, drum, bass and other tracks (stems) then solo, mute, adjust and export each one. The app packages named `-models` include a separation model, as does an app you build after fetching the model (see [`models/`](models/)); in the other packages and in the browser you add one yourself.
- **Loops on the beat.** Set A and B, snap them to the beat grid, halve or double them and save them per song. A metronome clicks on the song's own beats.
- **Made for phones.** Translucent glass controls in the style of Apple's Liquid Glass, touch feedback, a waveform with a magnifying loupe for precise seeking, lock-screen controls and, in the app, playback that continues with the screen locked.
- **Private.** No account, no tracking, no uploads. Your music never leaves your device.

## Get started

To try it without installing anything, open **<https://ps.sig9h.net/>** in a browser on your computer or phone.

To run it yourself, clone or download this repository (on GitHub: **Code → Download ZIP**), open a terminal in its folder, and run the command for where you want to use it:

| Where | How | You need |
| --- | --- | --- |
| Computer browser | `npm run serve`, then open <http://127.0.0.1:8123/player/> | [Node.js](https://nodejs.org/) 22 or later |
| Phone or tablet browser | `npm run serve:lan` on your computer, then open the `https://<LAN address>:8123/player/` address it prints | The same network; `openssl` on the computer |
| iOS app | `cd app && npm install && npm run ios`, then pick a simulator or your iPhone in Xcode and press Run | Node.js 22 and Xcode 27 (a signing team only for a real device); iOS 16.4 or later |
| Android app | `cd app && npm install && npm run sync:android`, then `cd android && ./gradlew assembleDebug`, and from that folder install `app/build/outputs/apk/debug/app-debug.apk` (for example with `adb install`) | Node.js 22, JDK 21 and the Android SDK; a 64-bit ARM phone or emulator with Android 7 or later |

The web player needs no build step and no `npm install`: the repository root has no dependencies.
Use a recent Chrome, Edge, Safari or Firefox. Choose a folder of MP3, M4A (AAC), FLAC, WAV, AIFF, Ogg Vorbis or Opus files (the browser does the decoding, so support varies a little between browsers), and the songs are analyzed in the background as they appear.
Touch and hold a song, or right-click it, for its menu: BPM and beat fixes, export, and stem separation.

> [!IMPORTANT]
> Browsers only play ProStretch's audio on pages from this computer (`127.0.0.1` or `localhost`) or from an `https://` address. On a phone, open the `https://` address that `npm run serve:lan` prints. Its certificate is self-signed, so the browser warns you the first time, and again whenever your computer's network address changes: choose to continue (*Advanced → Proceed* in Chrome, *Show Details → visit this website* in Safari).

On iPhone and iPad you can add the page to the home screen to use it full screen.
The [app](app/README.md) wraps the same player in [Capacitor](https://capacitorjs.com/). On top of the browser version, it remembers your music folder on phones, decodes long files with the system decoder, keeps playing with the screen locked, runs its bundled model and models installed from a model source natively (on iOS, those whose source lists a Core ML copy), and uses system haptics. Exports are saved through the share sheet on iOS and the system save dialog on Android.

## Features

<details>
<summary><b>Library</b></summary>

- Open a folder (subfolders included), individual songs, or drop files and folders onto the window. Browsers with the system folder picker, such as Chrome and Edge on a computer, remember the folder.
- Reads title, artist, cover and BPM tags from MP3 (ID3), FLAC and M4A, and guesses missing titles from file names.
- Search titles, artists and file names; sort by folder order, title, artist, BPM, duration or date modified, in either direction; filter by BPM range.
- Browse libraries folder by folder; playback stays in the folder you started from.
- Long lists stay fast: only the rows on screen are drawn.
- Large files such as hour-long mixes are decoded page by page as they play: in the browser for MP3, M4A (AAC-LC), Ogg Vorbis / Opus, WAV, FLAC and AIFF; in the app with the system decoder.
- Surround files (3 to 6 channels and 7.1) are folded down to stereo with the ITU-R BS.775 weights, the LFE left out, in the browser and in both apps' decoders.

</details>

<details>
<summary><b>BPM analysis and sync</b></summary>

- Background analysis finds the BPM, beat grid, downbeat, time signature and loudness of every song (from the first 10 minutes of very long files), and caches the results.
- *Sync BPM* plays every song with a measured or tagged BPM at a target from 60 to 200 BPM. With *Half / Double-Time Matching* (on by default), a song that would need more than ×1.5 or less than ×⅔ is matched at half or double time.
- *Prefer BPM from File Tags*, *Double-Time Correction* (a small learned model that catches half-tempo readings) and *Off-Beat Correction* (moves the beat grid by half a beat when it has locked onto the off-beats) can each be switched off; changing either correction re-analyzes every song.
- Songs whose tempo drifts, such as live recordings, get a beat-by-beat map that the metronome and the beat ruler follow while the song uses its detected BPM.
- Per song: nudge the BPM, halve, double, round or tap it in; set the time signature, downbeat, off-beat shift and metronome offset. Your edits survive re-analysis.

</details>

<details>
<summary><b>Playback and sound</b></summary>

- Speed ×0.15–×4 (down to ×0.05 with *Extra-Slow Speeds*); pitch ±12 or ±24 semitones in steps you choose; *Speed Changes Pitch* for a vinyl-style effect.
- Formant: switch it on to keep a voice's character when the pitch moves, and shift it by up to ±24 semitones with the *Formant* slider. For songs with a separated vocal, *Formant Scope* → *Advanced* changes the vocals only.
- A metronome on the song's own beats at the tempo you hear, with a higher click on the first beat of each bar and its own volume; the clicks stay out of exports.
- Knobs you can drag in any direction, tap for exact values, double-tap to reset, or turn with the mouse wheel and arrow keys.
- Equalizer (5 or 10 bands, ±12 dB, with presets), compressor (presets or full control), balance, and *Normalize Volume*, which only turns loud songs down.
- Play modes: in order, repeat all, repeat one and shuffle.
- Lock-screen and media-key controls with title, cover and position. The iPhone silent switch doesn't mute playback.

</details>

<details>
<summary><b>Loops, details and export</b></summary>

- A detail page with a zoomable waveform, a beat ruler, a position readout to hundredths of a second, and A–B loop controls.
- Drag loop points beat by beat, loop one bar with a single tap, and save loops per song.
- Loops repeat without a gap or click, and the metronome stays in time across the loop point.
- Export a song or a section of it as a 24-bit WAV with its own speed, pitch, formant and EQ, and preview it first.

</details>

<details>
<summary><b>Design and accessibility</b></summary>

- Glass controls with real refraction in Chrome and Edge, and a blurred glass in Safari and Firefox; the background takes its colors from the cover.
- A flowing wave that reacts to the bass, mids, highs and beats of the music, or a scrolling waveform of what is playing (*Waveform*: *Flow* / *Scroll*).
- Light, dark and automatic appearance; English and Simplified Chinese.
- Follows *Increase Contrast*, *Reduce Motion* and, on iPhone and iPad, the system text size. *Reduce Transparency* is followed in the iOS app and in Chrome and Edge (Safari and Firefox don't report it to web pages).
- Works with screen readers and the keyboard, with shortcuts for play, seek, tempo, pitch, sync and views.

</details>

## Stem separation

ProStretch can split a song into stems (for example vocals, drums, bass and other) on your device, then mix, adjust and export them, or apply the formant to the vocals only.

> [!NOTE]
> The app packages that carry a model ship with one, SCNet-Tran from the [Music-Source-Separation-Training](https://github.com/ZFTurbo/Music-Source-Separation-Training) project, installed at first start. Its files are not in this repository: they are large, and every model keeps its own license and training-data terms. `sh models/get-model.sh` (`models\get-model.bat` on Windows) downloads the original checkpoint from that project's release and converts it on your computer, and an app build then picks the files up from `models/`; [models/README.md](models/README.md) has the details. The web player starts without a model. To add one, open **Settings → Models**: choose *Import Models from Files…* and select its `models.json` together with the `.onnx` file, or, under *Model Sources*, enter the `https://` address of a `models.json` on a server that sends CORS headers.

- **Supported models:** SCNet, and spectrogram models in the HTDemucs, BS-RoFormer and Mel-Band RoFormer layouts, exported with the short-time Fourier transform kept outside the network. The format is described in the [player docs](player/README.md#stem-separation).
- **Where it runs:** with ONNX Runtime Web, on the GPU through WebGPU when available and otherwise on the CPU. In the apps, the bundled model and any model installed from a model source run natively instead: through Core ML on iOS (when its entry lists a Core ML copy) and ONNX Runtime on Android. Models imported from files always run in the page. Downloads are checked against the size and SHA-256 that the model source lists.
- **With the result:** each stem has solo, mute, volume, speed, pitch, formant, EQ and compressor, and the stems export as one WAV or one per stem. *Separate All Songs…* processes a whole library, keeping every stem or only the vocals.

## Privacy

- No account, no analytics, no tracking. The page loads nothing from other sites.
- Your music is read from the folder you choose and is never uploaded. Analysis, settings and stems are stored on the device.
- The only network use is a model source or model download that you add yourself.
- In the app, analysis results and your per-song edits are also kept in a hidden `.prostretch.json` file in the music folder, so they travel with it.
- The app's diagnostic log stays on the device and leaves out song titles and file names. The iOS privacy manifest declares no tracking and no collected data.

## Known limitations

- iPhone and iPad browsers pause web audio when the screen locks or you switch apps; the app doesn't.
- The browser version has no offline mode: the page is loaded from a server every time it is opened (<https://ps.sig9h.net/>, or `npm run serve` / `npm run serve:lan` on your own computer, which then has to stay on and on the same network as the phone).
- Remembering a folder across visits needs a browser with the system folder picker, such as Chrome or Edge on a computer. Other browsers ask again, and a few can only open individual songs.
- Stems take space: the four stems of a 4-minute song use about 170 MB.
- The vocals-only formant applies to playback. A normal export applies the formant to the whole mix; to change only the vocal in a file, use *Separate & Export* and adjust the vocal stem.
- Large separation models are slow. The RoFormers run far slower than real time on the CPU, and BS-RoFormer can't use WebGPU (it needs more storage buffers than browsers allow), so in the browser it always runs on the CPU: usable for a single song on a computer, not measured on a phone.
- Long background sessions, lock-screen buttons and haptics haven't been checked on real devices, and the iOS Simulator and the Android emulator can't fully show them.

More in the [player docs](player/README.md#known-limitations).

## How it works

```mermaid
flowchart TB
  A["Decoded song, held by the AudioWorklet (whole or page by page)"] -- "input blocks" --> W
  subgraph W["Render worker"]
    direction LR
    V["Phase vocoder:<br>stretch time"] --> F["Formant<br>envelope"] --> R["Resampler:<br>shift pitch"]
  end
  W -- "256-sample batches" --> L
  subgraph L["AudioWorklet (audio clock)"]
    direction LR
    G["Normalize<br>Volume"] --> C["Compressor<br>(optional)"] --> LIM["Look-ahead<br>limiter"]
  end
  L --> O["EQ → balance → final look-ahead limiter<br>(the metronome's clicks join here) → speakers"]
```

**Two threads.** The AudioWorklet holds the decoded song and feeds it in blocks to a render worker, which runs the engine and keeps a fraction of a second of audio ready.
The worklet plays that audio on the audio clock and applies the first part of the output stage: the *Normalize Volume* gain, the compressor and a look-ahead limiter.
The EQ, the balance and a second look-ahead limiter follow in the Web Audio graph. Peaks are always brought down by the limiters, never clipped.
Because the engine never runs on the audio thread, turning a knob or loading a song doesn't make the sound stutter.
Each tempo change is tied to a known output sample, so the position and the metronome follow what you hear.
Export runs the same engine, compressor and limiters offline, so a file sounds like what was played.

**The engine.** A phase vocoder stretches time, then a cubic resampler moves the pitch.
Peak phase locking keeps each partial coherent, and transients are detected from where their energy sits in the window, so drum hits keep their shape instead of smearing.
Formants are kept or moved with an envelope estimated from the original spectrum (an all-pole fit on a mel scale), applied before resampling.
The same algorithm is written twice behind one interface: plain JavaScript (the reference and the fallback) and C compiled to WebAssembly with 128-bit SIMD, about 3–4× faster.
An equivalence test keeps the two in step, and a bit-exact fingerprint of their output catches any unintended change in sound.

**Analysis.** Each song is decoded once at 22,050 Hz (by the browser, or by the system decoder in the app) and measured in a background worker:
the BPM and beat grid, the downbeat and time signature, a beat-by-beat map when the tempo drifts, and the EBU R128 loudness. A small learned model checks for half-tempo readings and doubles them, never past 200 BPM.

The engine has no dependencies and also runs in Node:

```js
import { readFileSync } from "node:fs";
import { useProWasm, createProEngine, renderOffline } from "./engine/index.js";

// optional: without it, or where wasm SIMD is missing, the JavaScript implementation is used
useProWasm(readFileSync("engine/pro-engine.wasm"));

// your audio and settings: here one second of stereo silence, 25% faster and 3 semitones up
const count = 48000, input = [new Float32Array(count), new Float32Array(count)];
const tempo = 1.25, pitchSemitones = 3, formantSemitones = 0;
const output = [new Float32Array(2 * count), new Float32Array(2 * count)];

const engine = createProEngine({
  channels: 2, sampleRate: 48000,
  timeRatio: 1 / tempo,                       // 0.5 = twice as fast
  pitchRatio: 2 ** (pitchSemitones / 12),
});
// push the same amount for every channel, then process the input that fills whole frames
for (let ch = 0; ch < 2; ch++) engine.push(ch, input[ch], count);
engine.pump();
// ask once (it counts channel 0), then read that much from every channel
const ready = engine.available();
for (let ch = 0; ch < 2; ch++) engine.readInto(ch, output[ch], ready);

// or a whole recording at once (input = one Float32Array per channel)
const out = renderOffline(input, {
  sampleRate: 48000, tempo, pitchSemitones, formantSemitones,
});
```

`renderOffline` returns exactly `input length / tempo` samples and does not take out the engine's own delay: the output starts with that delay as near-silence (4098 samples, 85 ms, at tempo 1 and 48 kHz; it grows with the stretch ratio) and the same length of the input's end is cut. To line the result up with the input, measure the delay for your settings the way [`player/audio/latency.js`](player/audio/latency.js) does and render that much extra input (zeros) at the end.

The [engine README](engine/README.md) has the full interface, the algorithm in detail, benchmarks and evaluations; [engine/DESIGN.md](engine/DESIGN.md) gives the reasoning behind the vocoder.

## Development

You need Node.js 22 or later and a POSIX shell (macOS or Linux; on Windows, WSL).
Chrome or Chromium runs the browser tests (set `CHROME_PATH` if it isn't found; without one, `npm run test:e2e` prints a notice and exits successfully), and ffmpeg is used by the audio-format test when present.
[zig](https://ziglang.org/) is needed only to rebuild the WebAssembly, and Python only for the model-export and tempo-model training tools.

| Command | What it does |
| --- | --- |
| `npm run serve` | Development server on this computer only |
| `npm run serve:lan` | The same on your local network: HTTP and HTTPS on one port, so anyone on that network can read the repository's files |
| `npm test` | Everything that runs in Node alone: the engine (JS and wasm) and its argument handling, the playback chain (worklet and render thread, loops, parameter changes, the end of a song), the analysis, the player's unit tests, the stem-separation codec, the metronome, the development server, the CSS format check and the structure check |
| `npm run test:player` | Only the player's unit tests |
| `npm run test:css` / `npm run format:css` | Checks / rewrites the formatting of `player/styles/*.css` |
| `npm run test:structure` | Checks that the player's classes don't reach into each other's fields |
| `npm run test:e2e` | End-to-end tests that drive the real player in headless Chrome (about 5 minutes) |
| `npm run test:equivalence` | Compares the wasm and JavaScript engines by spectrum and level (about a minute) |
| `npm run test:fingerprint` | Bit-exact fingerprint of both engines' output, against a baseline made on arm64 macOS |
| `npm run bench` | Engine speed, JavaScript against wasm |
| `npm run build:wasm` | Rebuilds `engine/pro-engine.wasm` from `engine/wasm/` |
| `npm run test:soak` / `npm run test:idle` | Long random-action and memory soaks in headless Chrome |
| `npm run audit:screens -- <dir>` | Checks 22 screen sizes × 25 screens for clipped or covered controls |

The JavaScript engine is the reference. A change to the algorithm goes into both the JavaScript in `engine/` and the C in `engine/wasm/`, followed by `npm run build:wasm`, `npm run test:equivalence` and `npm run test:fingerprint`; the fingerprint baseline is rewritten (`node tools/engine-fingerprint.mjs --save`) only when the sound is meant to change.

GitHub Actions ([`web.yml`](.github/workflows/web.yml)) runs `npm test`, the equivalence test, the fingerprint and the end-to-end tests on every push to `main` and every pull request.
A push to `main` that passes `npm test` and the equivalence test is published to GitHub Pages; the fingerprint and the end-to-end tests run beside it and don't hold the deployment back.
A tag named `v*` builds the Android and iOS apps, each with and without the separation model, and attaches them to a release ([`release.yml`](.github/workflows/release.yml), whose header also says how the packages are signed).

<details>
<summary><b>Project layout</b></summary>

| Path | Contents |
| --- | --- |
| [`player/`](player/) | The ProStretch web player: interface, library, analysis worker, playback, export and stem separation ([docs](player/README.md)) |
| [`app/`](app/) | The iOS and Android app: a Capacitor shell with one native plugin ([docs](app/README.md)) |
| [`engine/`](engine/) | The time-stretch, pitch-shift and formant engine: JavaScript, the compiled wasm, and its C source in `engine/wasm/` ([docs](engine/README.md)) |
| [`audio/`](audio/) | The two real-time threads: the AudioWorklet and the render worker |
| [`analysis/`](analysis/) | BPM, beat grid, downbeat and loudness analysis, and the tempo-doubling models |
| [`models/`](models/) | The model source for the bundled model (`models.json`, SCNet-Tran) and how to make its model files |
| [`tools/`](tools/) | Benchmarks, the engine fingerprint, formant evaluations, the CSS formatter, the structure check, the README image generator, model export ([docs](tools/separate/README.md)) and tempo-model training |
| [`test/`](test/) | Unit, real-time chain, end-to-end and soak tests; the iOS UI tests are described in [`test/player/ios-ui/`](test/player/ios-ui/README.md) |
| [`docs/images/`](docs/images/) | The images in this README, made by `node tools/readme-images.mjs` |
| `server.js` | The development server (no dependencies) |
| [`.github/`](.github/) | The GitHub Actions workflows: tests, the GitHub Pages deployment and the app packages for a release |
| [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) | Third-party work in the repository and the apps, with license texts |

</details>

## Contributing

Issues and pull requests are welcome. Please run `npm test`, and `npm run test:e2e` for interface changes, before opening a pull request.
For a sound problem, include the device, the browser or app, the settings used and, if you can share it, a short clip.
Interface text is written in English in the source; the Chinese wording lives in [`player/platform/i18n.js`](player/platform/i18n.js), keyed by the English text. Add the Chinese for new strings there.
The same goes for an error message that can reach the screen. The diagnostic log and tool output are English only.
The native apps' own messages are English with Chinese translations in `app/ios/App/App/zh-Hans.lproj/` and `app/android/app/src/main/res/values-zh/`.

## License

ProStretch is licensed under the [Mozilla Public License 2.0](LICENSE) (MPL-2.0). It is a file-level copyleft: you can use ProStretch in a larger work under other licenses, but if you distribute changed versions of its files, their source must be available under the MPL.
Third-party code, icons and shader code in the repository keep their own licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists each piece, where it is used and its license text. Separation models keep their own terms. The sample songs in `player/samples/` are not under the MPL either: see [player/samples/README.md](player/samples/README.md).

## Acknowledgements

ProStretch builds on other people's work. Thank you to all of them.

**Code and artwork**

- [ONNX Runtime](https://onnxruntime.ai/) by Microsoft (MIT) runs the separation models: ONNX Runtime Web, vendored in `player/vendor/ort/`, in the browser, and ONNX Runtime for Android in the Android app.
- [quick-liquid](https://github.com/amarnath3003/quickLiquid) by Amarnath (MIT), vendored in `player/vendor/quick-liquid/`, draws the refracting glass.
- [Capacitor](https://capacitorjs.com/) by Ionic (MIT) is the shell of the iOS and Android app. With it come Apache Cordova and, on Android, AndroidX and the libraries it uses (the Kotlin standard library, kotlinx.coroutines, the JetBrains annotations, JSpecify, Guava's `ListenableFuture` and the FlatBuffers runtime), all Apache-2.0, plus a few files from Google and Android (Apache-2.0) and react-native-image-crop-picker (MIT) inside Capacitor for Android, and Chromium files (BSD-3-Clause) inside Capacitor for Android and AndroidX WebKit.
- The flowing wave (`player/widgets/glow.js`), which also paints the app icon's background and the banner above, is adapted from the wave demo in aaaa-zhen's [glsl-playground](https://github.com/aaaa-zhen/glsl-playground) (MIT), which aaaa-zhen presents as a recreation of an animation in Apple's iOS, restored from its compiled shader.
- The play-mode icons, the loop button and the empty-library note are adapted from [Lucide](https://lucide.dev/) (ISC) and [Feather](https://feathericons.com/) (MIT).
- The wasm SIMD check in `engine/index.js` uses the probe module of [wasm-feature-detect](https://github.com/GoogleChromeLabs/wasm-feature-detect) by Google (Apache-2.0).
- The K-weighting filter of the loudness measurement is ported from [libebur128](https://github.com/jiixyj/libebur128) by Jan Kokemüller (MIT).
- The model export tools build on [Music-Source-Separation-Training](https://github.com/ZFTurbo/Music-Source-Separation-Training) by Roman Solovyev (ZFTurbo), with code from [SCNet](https://github.com/starrytong/SCNet), Phil Wang's [BS-RoFormer](https://github.com/lucidrains/BS-RoFormer) and [Demucs](https://github.com/facebookresearch/demucs) (all MIT), [coremltools](https://github.com/apple/coremltools) (BSD-3-Clause) and [librosa](https://librosa.org/) (ISC).

**Music**

- The songs that come with the player (`player/samples/`) are by Sig9h and by [Kolaa](https://github.com/tatsu68) feat. 熊子, included with their permission. They remain © their artists and are not under the MPL: see [player/samples/README.md](player/samples/README.md).

**Research**

- Time stretching: M. Dolson, "The phase vocoder: a tutorial" (1986); J. Laroche and M. Dolson, "Improved phase vocoder time-scale modification of audio" (1999); A. Röbel, "A new approach to transient processing in the phase vocoder" (DAFx 2003). The engine's full reference list is in [engine/DESIGN.md](engine/DESIGN.md#references).
- Dynamics: D. Giannoulis, M. Massberg and J. D. Reiss, "Digital dynamic range compressor design—a tutorial and analysis" (JAES 2012), for the compressor and the limiter.
- Beats: D. P. W. Ellis, "Beat tracking by dynamic programming" (JNMR 2007), for the beat tracker and the tempo prior.
- Double-time correction: H. Schreiber and M. Müller, "A post-processing procedure for improving music tempo estimates using supervised learning" (ISMIR 2017).
- Loudness: ITU-R BS.1770-4 and EBU R 128. Surround fold-down: ITU-R BS.775.
- Stem separation: SCNet (W. Tong et al., ICASSP 2024), HTDemucs (S. Rouard, F. Massa and A. Défossez, ICASSP 2023; its spectrogram convention comes from A. Défossez's Hybrid Demucs, ISMIR 2021 MDX workshop), BS-RoFormer (W.-T. Lu et al., ICASSP 2024) and Mel-Band RoFormer (J.-C. Wang, W.-T. Lu and M. Won, 2023).
- Colors: Björn Ottosson's OKLab. Filters: Robert Bristow-Johnson's Audio EQ Cookbook.

**Data**

- The double-time models in `analysis/` were trained on GiantSteps Tempo (P. Knees et al., ISMIR 2015) with the crowdsourced v2 annotations by H. Schreiber and M. Müller (ISMIR 2018, [CC BY 4.0](https://zenodo.org/records/3553625)), and the small network also on GTZAN (G. Tzanetakis and P. Cook, 2002) with the tempo annotations published by S. Böck, M. E. P. Davies and P. Knees with their ISMIR 2019 paper ([superbock/ISMIR2019](https://github.com/superbock/ISMIR2019)), who name U. Marchand and G. Peeters (DAFx 2015) as the source of their GTZAN annotations; the copy used is [TempoBeatDownbeat/gtzan_tempo_beat](https://github.com/TempoBeatDownbeat/gtzan_tempo_beat).
- Two beat-detection constants were set against beat and downbeat labels produced offline by [All-In-One](https://github.com/mir-aidj/all-in-one) (T. Kim and J. Nam, WASPAA 2023).
- The separation model in the apps, ZFTurbo's SCNet-Tran, was trained on MUSDB18-HQ (Z. Rafii et al., 2019), which may be used for educational, non-commercial purposes only.

The apps show the license texts of what they contain under **Settings → Open Source Licenses**.
