# Third-party notices

ProStretch is licensed under the [Mozilla Public License 2.0](LICENSE). This file lists the work of other people that is included in this repository or in the apps built from it, where it is used, and under which licence. Code adapted from another project also names its source in the file, where the borrowed part sits; the Capacitor template files and the images rendered with the adapted shader are covered by their rows below. The licence texts are at the end.

In the player and the apps, Settings → Open Source Licenses shows the same list for what they contain.

## In the player and the apps

| Work | Where | Licence and copyright |
|---|---|---|
| [ONNX Runtime](https://onnxruntime.ai/) Web 1.30.0 | `player/vendor/ort/`, runs separation models | MIT, Copyright (c) Microsoft Corporation |
| [quick-liquid](https://github.com/amarnath3003/quickLiquid) 0.1.2 | `player/vendor/quick-liquid/`, the refracting glass | MIT, Copyright (c) 2026 Amarnath |
| [libebur128](https://github.com/jiixyj/libebur128) | `kWeighting()` in `analysis/loudness.js` is ported from its `ebur128_init_filter` | MIT, Copyright (c) 2011 Jan Kokemüller |
| [glsl-playground](https://github.com/aaaa-zhen/glsl-playground) by aaaa-zhen | the fragment shader in `player/widgets/glow.js` is adapted from its wave demo; the same shader renders the app icon background (`app/resources/ProStretch.icon/Assets/aurora-*.png`, the Android launcher icons, the icon previews `app/resources/logo-preview-*.png`), the README banners and the wave in the README's library screenshot (`docs/images/screen-library.webp`) | MIT, as the project's README states (the repository has no licence file or copyright line). aaaa-zhen presents the demo as a recreation of an animation in Apple's iOS, restored from its compiled shader; the MIT grant can only cover aaaa-zhen's own work. |
| [wasm-feature-detect](https://github.com/GoogleChromeLabs/wasm-feature-detect) | the 31-byte SIMD probe module in `engine/index.js` | Apache-2.0, Copyright 2019 Google Inc. |
| [Feather](https://github.com/feathericons/feather) | the shuffle icon in `player/ui/play-queue.js` and the empty-library note in `player/index.html`, adapted from `shuffle` and `music` | MIT, Copyright (c) 2013-2023 Cole Bemis |
| [Lucide](https://github.com/lucide-icons/lucide) | the repeat, repeat-one and in-order play-mode icons in `player/ui/play-queue.js` and the loop button in `player/index.html`, adapted from `repeat` and `arrow-right-to-line` | ISC, Copyright (c) 2026 Lucide Icons and Contributors |

ONNX Runtime's WebAssembly file includes third-party components (ONNX, Protocol Buffers, Abseil, FlatBuffers, Eigen, nlohmann/json, SafeInt and others). Their notices are in [`player/vendor/ort/ThirdPartyNotices.txt`](player/vendor/ort/ThirdPartyNotices.txt), unchanged from the onnxruntime 1.30.0 Python package (the npm package does not include it). The ThirdPartyNotices.txt of ONNX Runtime 1.31.1, which the Android app uses, is identical (the Android package itself includes none).

## In the native apps only

| Work | Where | Licence and copyright |
|---|---|---|
| [Capacitor](https://capacitorjs.com/) 8.6.2 | the iOS and Android app shell; the template files in `app/ios/` and `app/android/` come from `@capacitor/cli` | MIT, Copyright (c) 2017-present Drifty Co.; Copyright 2020-present Ionic |
| SCNet-Tran separation model | packed into the apps from `models/` (the files are not in this repository): the checkpoint `model_scnet_tran_sdr_8.9272.ckpt` from [Music-Source-Separation-Training](https://github.com/ZFTurbo/Music-Source-Separation-Training) release v1.0.14, converted to Core ML and ONNX; a variant of [SCNet](https://github.com/starrytong/SCNet); trained on MUSDB18-HQ | MIT (the repositories' licence; none is stated separately for the weights), Copyright (c) 2024 Roman Solovyev (ZFTurbo); Copyright (c) 2024 starrytong |
| [Apache Cordova](https://cordova.apache.org/) | Capacitor's Cordova compatibility layer: CapacitorCordova (iOS) and `org.apache.cordova:framework` 14.0.1 (Android) | Apache-2.0, NOTICE below |
| ONNX Runtime for Android 1.31.1 | Gradle dependency of the Android app | MIT, Copyright (c) Microsoft Corporation; third-party notices as above |
| [AndroidX](https://developer.android.com/jetpack/androidx) | Android: appcompat 1.7.1, coordinatorlayout 1.3.0, core-splashscreen 1.2.0, and the activity, core, fragment and webkit libraries Capacitor uses (webkit also contains Chromium files, see below) | Apache-2.0, Copyright The Android Open Source Project |
| Libraries that AndroidX depends on | Android: the [Kotlin](https://kotlinlang.org/) standard library, [kotlinx.coroutines](https://github.com/Kotlin/kotlinx.coroutines) 1.8.1 and the JetBrains annotations; [JSpecify](https://jspecify.dev/); Guava's `ListenableFuture` | Apache-2.0; Copyright JetBrains s.r.o. and Kotlin Programming Language contributors; Copyright 2000-2021 JetBrains s.r.o.; Copyright 2018-2022 The JSpecify Authors; Copyright (C) 2007 The Guava Authors; kotlinx.coroutines NOTICE below |
| [FlatBuffers](https://github.com/google/flatbuffers) Java runtime 1.12.0 | Android: bundled inside AndroidX emoji2, renamed to `androidx.emoji2.text.flatbuffer` | Apache-2.0, Copyright 2014 Google Inc.; its `Utf8Safe` comes from Protocol Buffers: BSD-3-Clause, Copyright 2008 Google Inc. (licence text under protocolbuffers/protobuf in [`player/vendor/ort/ThirdPartyNotices.txt`](player/vendor/ort/ThirdPartyNotices.txt)) |
| Google and Android code in Capacitor for Android | `com.getcapacitor.WebViewLocalServer`; `com.getcapacitor.UriMatcher` | Apache-2.0, Copyright 2015 Google Inc.; Copyright (C) 2006 The Android Open Source Project |
| [react-native-image-crop-picker](https://github.com/ivpusic/react-native-image-crop-picker) | portions of `com.getcapacitor.FileUtils` in Capacitor for Android | MIT, Copyright (c) 2017 Ivan Pusic |
| [Chromium](https://www.chromium.org/) | `com.getcapacitor.AndroidProtocolHandler` in Capacitor for Android; the WebView boundary interfaces (`org.chromium.support_lib_boundary`) inside AndroidX WebKit | BSD-3-Clause, Copyright 2012 The Chromium Authors; Copyright 2018-2025 The Chromium Authors |

Apache Cordova's NOTICE files read:

```
Apache Cordova
Copyright 2012 The Apache Software Foundation        (cordova-ios)
Copyright 2015-2020 The Apache Software Foundation   (cordova-android)

This product includes software developed at
The Apache Software Foundation (http://www.apache.org/).
```

kotlinx.coroutines' NOTICE file reads:

```
kotlinx.coroutines library.
Copyright 2016-2024 JetBrains s.r.o and contributors
```

## In the tools only

| Work | Where | Licence and copyright |
|---|---|---|
| [coremltools](https://github.com/apple/coremltools) 9.0 | `_cast` in `tools/separate/export_coreml.py` is adapted from its torch frontend | BSD-3-Clause, Copyright © 2020-2023, Apple Inc. |
| [librosa](https://github.com/librosa/librosa) 0.10 | `tools/separate/stub/librosa/filters.py` is condensed from `filters.mel`, `hz_to_mel` and `mel_to_hz` | ISC, Copyright (c) 2013--2023, librosa development team |
| [Music-Source-Separation-Training](https://github.com/ZFTurbo/Music-Source-Separation-Training) | the model code the scripts in `tools/separate/` run, from a checkout; parts of the SCNet forward pass are restated in `scnet_core.py`, which `export_scnet.py` and `export_coreml.py` share | MIT, Copyright (c) 2024 Roman Solovyev (ZFTurbo) |
| [SCNet](https://github.com/starrytong/SCNet) | the SCNet forward pass restated in `tools/separate/scnet_core.py` | MIT, Copyright (c) 2024 starrytong |
| [BS-RoFormer](https://github.com/lucidrains/BS-RoFormer) (PyTorch implementation by Phil Wang) | the RoFormer forward pass restated in `tools/separate/export_spec.py` | MIT, Copyright (c) 2023 Phil Wang |
| [Demucs](https://github.com/facebookresearch/demucs) | the HTDemucs spectrogram convention reproduced in `tools/separate/export_spec.py` | MIT, Copyright (c) Meta Platforms, Inc. and affiliates |
| Gradle wrapper | `app/android/gradlew`, `gradlew.bat`, `gradle/wrapper/` | Apache-2.0, with its own headers and licence inside the jar |

## Data the shipped models were trained on

The tempo models in `analysis/tempo-octave-model.js` contain no third-party data, only weights learned from it:

- the GiantSteps Tempo dataset (P. Knees et al., ISMIR 2015), labelled with "New crowdsourced annotations for the GiantSteps Tempo dataset" by Hendrik Schreiber and Meinard Müller (https://zenodo.org/records/3553625), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) and used unchanged as training labels;
- for the small network also GTZAN (G. Tzanetakis and P. Cook, 2002), with the tempo annotations published with S. Böck, M. E. P. Davies and P. Knees, "Multi-task Learning of Tempo and Beat: Learning One to Improve the Other" (ISMIR 2019; [superbock/ISMIR2019](https://github.com/superbock/ISMIR2019)), who name U. Marchand and G. Peeters, "Swing ratio estimation" (DAFx 2015), as the source of their GTZAN annotations. The identical copy used is [TempoBeatDownbeat/gtzan_tempo_beat](https://github.com/TempoBeatDownbeat/gtzan_tempo_beat). No licence is stated for these annotations.

The separation model in the apps, SCNet-Tran, was trained on MUSDB18-HQ (Z. Rafii et al., 2019), which is provided for educational, non-commercial use; [models/README.md](models/README.md) has its full credit. The model files are not in this repository.

## Songs that come with the player

The recordings in `player/samples/` are not software and not under the MPL-2.0. They are © their artists, included with their permission, and may be shared together with ProStretch, unchanged ([player/samples/README.md](player/samples/README.md)):

- *Happy Code* by Sig9h
- *Ichirin Final*, *お待たせさよなら（໒꒱）* and *ひカリモノあツメ（ノ）すゝめ知り鳥げー夢* by [Kolaa](https://github.com/tatsu68) feat. 熊子

## Licence texts

### MIT License

Applies to ONNX Runtime, quick-liquid, Capacitor, libebur128, glsl-playground, Feather, react-native-image-crop-picker, Music-Source-Separation-Training, SCNet, BS-RoFormer and Demucs, each with its copyright line above (glsl-playground's repository has none; its author is aaaa-zhen).

```
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### ISC License

Applies to Lucide and librosa, each with its copyright line above.

```
Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

### BSD 3-Clause License (coremltools)

```
Copyright © 2020-2023, Apple Inc. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice,
   this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder(s) nor the names of any
   contributors may be used to endorse or promote products derived from this
   software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.
```

### BSD 3-Clause License (Chromium)

Applies to the Chromium files in Capacitor for Android and AndroidX WebKit, with their copyright lines above (Copyright 2012 The Chromium Authors; Copyright 2018-2025 The Chromium Authors).

```
Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * Neither the name of Google LLC nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### Apache License 2.0

Applies to Apache Cordova, AndroidX and the libraries it depends on (the Kotlin standard library, kotlinx.coroutines, the JetBrains annotations, JSpecify and Guava's `ListenableFuture`), the FlatBuffers runtime inside AndroidX emoji2, the Google and Android code in Capacitor for Android, and the Gradle wrapper. The full text is in [`player/licenses/Apache-2.0.txt`](player/licenses/Apache-2.0.txt), which the player and the apps also show.
