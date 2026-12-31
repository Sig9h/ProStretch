# The engine

A time-stretch / pitch-shift / formant engine for the browser and Node, with no dependencies.
It is a phase vocoder with two implementations behind one interface: plain JavaScript in this folder, and C compiled to WebAssembly with SIMD in [`wasm/`](wasm/).
The one to use is chosen at run time.

This file covers the files, the interface, a summary of the algorithm, how the two implementations are kept in step, measurements and tests.
The reasoning behind the vocoder's choices and numbers is in [DESIGN.md](DESIGN.md); the formant method is explained at the top of `formant-env.js`.

## Files

```
index.js               entry point: createProEngine / useProWasm / proBackend / renderOffline
pro-engine-base.js     the interface (ProEngineBase) and what both implementations share:
                       argument checks, formant conversion, tail padding, offline rendering,
                       the transient gain curve
pro-engine.js          JS implementation: framing, stereo decoding, pitch resampling
pro-vocoder.js         core of the JS implementation: stereo encoding, phase vocoder,
                       peak phase locking, transient handling
formant-env.js         formants in the JS implementation
fft.js                 real FFT of the JS implementation (the beat detector and the stem
                       separation also use it, as a plain FFT)
pro-engine-wasm.js     wrapper around the wasm implementation
pro-engine.wasm        the wasm implementation, compiled from wasm/
compressor.js          output stage: compressor
lookahead-limiter.js   output stage: look-ahead limiter, and the settings of its two uses
                       (ENGINE_LIMIT, OUT_LIMIT)

wasm/engine.c          entry point of the C version (the counterpart of pro-engine.js)
wasm/vocoder.h         the counterpart of pro-vocoder.js
wasm/formant.h         the counterpart of formant-env.js
wasm/fft_impl.h        the counterpart of fft.js, as a template for float (SIMD) and double
wasm/fastmath.h        math functions without libc (atan2, exp, sin, cos, log)
wasm/alloc.h           grow-only memory allocation
wasm/gen-atan.mjs      generates the atan coefficients in fastmath.h
wasm/build.sh          compiles engine.c into ../pro-engine.wasm
```

`pro-engine.wasm` is part of the repository. Rebuilding it (`npm run build:wasm`) needs [zig](https://ziglang.org/) and is only necessary after changing the C source.
The checked-in binary is the output of zig 0.17.1; another version may give a module whose output differs in the last bits of a sum, which `npm run test:fingerprint` shows.

## Interface

Callers create and drive the engine through `index.js` only.
Three files are imported directly, beside it: the output stages `compressor.js` and `lookahead-limiter.js`, and the transform `fft.js`.

```js
import { useProWasm, proBackend, createProEngine, renderOffline } from "./engine/index.js";

// Optional. Returns false, and the JS implementation stays in use, where wasm SIMD is
// missing or compiling fails. It compiles synchronously: on a page's main thread, pass
// a WebAssembly.Module from WebAssembly.compile() instead of the bytes.
useProWasm(wasmBytes);
proBackend();                                // "wasm" or "js"

const engine = createProEngine({
  channels: 2, sampleRate: 48000,
  timeRatio: 1 / tempo,                      // 0.5 = twice as fast
  pitchRatio,                                // 2 ** (semitones / 12)
});

// push the same amount for every channel, then process the input that fills whole frames
for (let ch = 0; ch < 2; ch++) engine.push(ch, input[ch], count);
engine.pump();
// ask once (it counts channel 0), then read that much from every channel
const ready = engine.available();
for (let ch = 0; ch < 2; ch++) engine.readInto(ch, output[ch], ready);

engine.setRatios(timeRatio, pitchRatio);     // may change while running
engine.setFormantEnabled(true);              // off: formants follow the pitch
engine.setFormantSemitones(st);              // on: kept in place, then moved by st
engine.setFormantPreserve(true);             // on: kept in place, st ignored
engine.setFormantStrength(s);                // 0..1

// at the end of the input: push this many zeros (per channel) and pump, so that what the
// last samples produce comes out
engine.tailPadding;

engine.reset();                              // back to the state just after creation

// or a whole recording at once (input = one Float32Array per channel)
const out = renderOffline(input, { sampleRate, tempo, pitchSemitones, formantSemitones });
```

The full list of members, with their descriptions, is `ProEngineBase` in `pro-engine-base.js`. To add an implementation, extend that class and implement the members marked "[impl]".

**Arguments.** Bad arguments are made harmless rather than passed on:

- a ratio that is not a positive finite number counts as 1;
- a sample that is not finite goes in as 0;
- a `push` with a count of 0 or less does nothing, and a count beyond the length of the array given is cut to that length;
- a channel the engine does not have, or a channel count outside 1–8 at creation, throws a `RangeError`.

**The end of the input.** `tailPadding` is the number of zeros that empties the engine at the current ratios: one window and two hops, and more than that when the engine is shortening the sound (synthesis hop below the analysis hop).

**`reset()`** keeps the parameters and clears everything else. The output that follows is identical, sample for sample, to that of a new engine with the same parameters; the wasm version rebuilds in place without allocating new memory. The player uses it on every seek.

**`renderOffline`** returns exactly `input length / tempo` samples and does not take out the engine's own delay.
The output starts with that delay as near-silence (4098 samples, 85 ms, at tempo 1 and 48 kHz; it grows with the stretch ratio), and the same length of the input's end is cut.
To line the result up with the input, measure the delay for your settings the way `player/audio/latency.js` does and render that much extra input (zeros) at the end.

## Algorithm

```
input → framed at the analysis hop
      → vocoder: stretches time by timeRatio × pitchRatio, pitch unchanged
                 (formants are handled here, on the spectrum)
      → resampled by pitchRatio: the pitch changes, the length returns to timeRatio
      → output
```

### Vocoder (`pro-vocoder.js` / `wasm/vocoder.h`)

A phase vocoder with peak phase locking and transients handled by temporal centroid.
The top of the file outlines the algorithm and its references, and most thresholds are named constants.

- **Window.** 4096 samples below 64 kHz (so at 44.1 and 48 kHz), 8192 from 64 kHz and 16384 from 128 kHz.
  The synthesis window is a Hamming window to the 4th power. The analysis window is Hamming³ when stretching (a stretch ratio above 1) and Hamming⁴ otherwise.
- **Analysis hop.** It steps down as the stretch ratio (`timeRatio × pitchRatio`) grows. With the 4096 window:

  | stretch ratio | analysis hop |
  |---|---|
  | up to 2.2 | 512 |
  | 2.2 – 3.2 | 256 |
  | 3.2 – 5.2 | 128 |
  | 5.2 – 7 | 64 |
  | above 7 | the largest power of two that keeps the synthesis hop at most 256: 32 just above 7×, down to 2 above 64× |

  The stretch ratio is capped at 128. With the longer windows, the hops and the 256 limit scale by the same ×2 / ×4.
- **Stereo.** The two channels are encoded as 0.6L + 0.4R and 0.6L − 0.4R. Peaks, region classification and rotation angles are decided on the first of these and copied to the other, so the phase relationship between the channels is kept.
- **Transient gain.** The frame where a transient's phases are reset is raised by a calibrated curve over synthesis hop / window length (`transientGainFor`, a cubic polynomial in `pro-engine-base.js`).

### Formants (`formant-env.js` / `wasm/formant.h`)

An envelope `E` is estimated on the vocoder's analysis spectrum: harmonic peak interpolation, an all-pole fit on a mel axis, then smoothing along that axis.
Before resampling, each bin is multiplied by the gain `g(f) = E(f·val/fr) / E(f)`, where `val` is the pitch ratio and `fr` the formant ratio.

- **Limits on the gain.** Per bin, +20 / −30 dB. It is left alone where the input or the output frequency is below 200 Hz and faded in until both are above 400 Hz. The whole gain is then renormalized to keep the overall energy, by at most ±12 dB.
- **Smoothing in time** is done before the fit (average the spectra, then fit once). On a sudden rise in loudness (a drum hit, the start of a phrase) the new spectrum is used at once.
- **Smoothing in frequency** is done after the fit: a raised cosine over ±10 of the 257 mel points. It keeps the partials of a mix from turning the gain into a moving comb, which sounds like a flanger, and makes the formant peaks slightly flatter (the figures are in [DESIGN.md](DESIGN.md#7-formants)).
- **Channels.** Every channel shares the one gain computed from channel 0.
- **Bypass.** When `val = fr` the gain is 1 and the stage is bypassed: with the formant switched off, or with a pitch shift and a formant shift that cancel. No envelope is measured during a bypass, and the first frame that passes bypassed drops the envelope (`forget`). When the stage comes back, the estimate starts from the sound of that moment, as it does in a new engine.
- **Mixes.** Vocals and accompaniment share this one gain. In dense arrangements the accompaniment can still take on a slight flanging, a known trade-off: the smoothing reduces it but does not remove it. Treating the two separately needs source separation: for separated songs the player can apply the formant to the vocals only (see [../player/README.md](../player/README.md#stem-separation)).

### Output stages

The engine's output goes through a compressor and look-ahead limiters. Playback and export run the same code (`compressor.js`, `lookahead-limiter.js`), in the same order; there is no clipping stage anywhere in either chain.

| stage | playback | export (`player/stems/stem-stream.js`) |
|---|---|---|
| loudness pre-gain (*Normalize Volume*) | in the AudioWorklet | not applied |
| compressor | in the AudioWorklet, when switched on | when switched on |
| look-ahead limiter (`ENGINE_LIMIT`: 0.95, 5 ms look-ahead) | in the AudioWorklet | always |
| EQ | Web Audio filters | the same filters, computed offline |
| balance | Web Audio | not applied |
| final look-ahead limiter (`OUT_LIMIT`: 0.95, 3 ms look-ahead) | the `out-limiter` worklet node, always; the metronome's clicks join the signal just before it | only when the EQ is on |

Export does not apply the vocals-only formant either.

Song export always runs this chain. Stem export runs it on each stem separately, and only for stems whose speed, pitch, formant, EQ or compressor is not neutral; the others are read as stored. The stems are then summed, with no limiter after the sum (`player/stems/stem-mix.js`, `stem-sheet.js`).

## How the two implementations relate

The JS implementation is the reference for the algorithm and the fallback without wasm SIMD. The wasm implementation matches it section by section, and both must change together when the algorithm changes.

They differ only in numerical detail. The wasm build:

- does the vocoder's FFT and most per-bin arithmetic in single precision (the formant's mel-grid FFT stays double);
- uses its own polynomial `atan2` / `exp` (error about 1e-7) and double-precision series for `sin` / `cos` / `log`;
- is compiled with `-fassociative-math -freciprocal-math`.

A phase vocoder is very sensitive to such differences: one "transient / steady" decision flipping sends each partial's phase down another, equally valid path, giving a different waveform with the same spectrum.
So the equivalence test (`npm run test:equivalence`) does not compare waveforms. On the left channel it compares 1/3-octave band energies, 5 ms short-term levels and the overall level.

What it runs (the song clip is optional: `test/fixtures/song6s48.f32` is not in the repository, and the top of the test says how to make one):

| part | cases | with the song clip |
|---|---|---|
| A1 / A2: 3 synthetic signals × 12 tempo / pitch / formant settings, formants off and on | 72 | 96 |
| A3: the slowest tempos (stretch ratios of 20–80), 3 short excerpts × 4 settings, formants off and on | 24 | 24 |
| one 96 kHz case and one mono case | 2 | 2 |
| A4: the 200 ms after the formant is switched off and on again in the middle of a stream, 3 signals × 2 pitches | 6 | 8 |
| B: 30 random sequences of pushes, reads and parameter changes | 30 | 30 |
| total | 134 | 160 |

The largest differences in a run of A1 and A2, song clip included:

| wasm vs JS | mean spectral difference | energy-weighted | short-term level, 95th percentile | overall level |
|---|---|---|---|---|
| formant off | 0.09 dB | 0.04 dB | 0.36 dB | 0.01 dB |
| formant on | 0.33 dB | 0.26 dB | 1.23 dB | 0.14 dB |

In the streaming part (B), both sides have exactly the same hop, queue length, consumed and readable sample counts at every step, and the overall level differs by at most 0.14 dB.

These tests catch changes in timbre, loudness and transients but not differences at the phase level; they do not replace listening.
The test signals have content across the whole spectrum; on digitally clean, sparse material (two pure sines, for example) the two builds' formant stages can differ more than these figures show.

## Performance

Stereo 48 kHz, single-threaded in Node, fastest of several runs (`npm run bench`, Apple M5):

| case | JS per frame | wasm per frame | speed-up | wasm real-time headroom |
|---|---|---|---|---|
| no pitch shift (formants idle) | 177 µs | 59 µs | 3.0× | 181× |
| pitch +5 (formants working) | 293 µs | 74 µs | 4.0× | 144× |
| slow 0.25× | 234 µs | 62 µs | 3.8× | 172× |
| fast 4× | 237 µs | 62 µs | 3.8× | 43× |
| fast 2×, pitch −7 | 310 µs | 80 µs | 3.9× | 67× |

A frame is one analysis hop of input: 512 samples (about 10.7 ms) in four of the rows, 128 samples in the 0.25× row (a stretch of 4 uses the 128 hop).
When playing fast each second of output consumes more input frames, so the headroom is lower.

Where the wasm version gains:

- The FFT (the same radix-4 algorithm as `fft.js`) runs in single precision, four butterflies at a time with SIMD. With the 4096 and 16384 windows its leading radix-2 stage is merged into loading, and the spectrum split is vectorized too.
- Magnitudes and `atan2` are computed four bins at a time.
- When finding peaks, "which peak each bin belongs to" is one table lookup, with no per-bin search.
- In the formant code the envelope read positions are split into integer and fraction in advance, and frames without a HOLD region skip the per-bin statistics.

None of this changes the algorithm; the JS version keeps the plain way of writing it.

## Formant evaluation

`node tools/formant-truth.mjs` evaluates against ground truth with synthetic "source-filter" vowels.
The ideal output is "the vocal tract stays put and only the pitch changes" (or "only the tract moves").
The metric is the error of each harmonic's amplitude against the ideal, with the overall level difference removed: dB RMS, lower is better. In brackets, the noise between harmonics in dB. The tool also prints the worst single harmonic.

| operation | no processing | formant processing |
|---|---|---|
| pitch +5, formants kept | 7.4 | 2.7 (−64) |
| pitch −5, formants kept | 9.0 | 4.0 (−64) |
| pitch +12, formants kept | 10.6 | 3.6 (−39) |
| formant +5 | 9.1 | 3.9 (−64) |
| formant −5 | 7.4 | 2.7 (−64) |
| pitch +7, formant −3 | 10.5 | 3.2 (−56) |
| pitch −12 kept / formant +12 | 21.6 / 22.1 | 17.2 / 17.2 |

The table is for all-pole shaped vowels. With Gaussian-peak shapes (which do not favor an all-pole fit) the average over the eight is 12.7 / 4.7.
The last row is an extreme case: the formants must move to where there was almost no energy, needing a boost of over 30 dB, limited by the +20 dB gain ceiling.
These are metrics on synthetic signals, not the same as how it sounds.

`node tools/formant-shift-check.mjs` measures how far the formants actually move at pitch 0, ±5 and +12 (with formants on they should stay put; off, they should follow the pitch).
Each render is compared with a vowel synthesised at the new pitch and measured the same way, because the measurement alone reads up to about 10% off on an ideal signal (the envelope is only sampled at the harmonics). The tolerance is 10% (20% at ±12), and every case is within it.

## Tests

`npm test` runs every file in the first table (and the player's own tests, see the [player docs](../player/README.md)). The files marked "JS and wasm" run once for each implementation; the chain tests use wasm by default and the JS implementation with the argument `js`.

The engine alone:

| file | what it covers |
|---|---|
| `test/pro-engine.test.mjs` (JS and wasm) | identity, pitch and length after tempo / pitch changes, no NaN or silence over 30 settings, real-time rate, exact input accounting across hop changes (sample-by-sample continuity on the JS vocoder only), no level collapse after parameter changes, `reset()` identical to a new engine, and the formant switched off and on again following the sound of that moment |
| `test/engine-args.test.mjs` | argument handling, JS and wasm in one run: bad ratios count as 1, non-finite samples go in as 0, bad counts are ignored or clamped, bad channel counts and indexes throw `RangeError`; `tailPadding` empties the engine at nine settings |
| `test/engine-reuse.test.mjs` (JS and wasm) | one engine reused for seek after seek with `reset()`: the output equals a new engine's, sample for sample, whatever the engine was doing before |

The playback chain, with the AudioWorklet processor and the real render thread connected in one process (`test/worklet-chain.mjs` emulates the worklet's clock and the message ports):

| file | what it covers |
|---|---|
| `test/realtime.test.mjs` | a tone through the whole chain: output length within 5%, a real signal, no NaN (underruns are printed), the "ended" message |
| `test/realtime-rebuild.test.mjs` | the render thread replaced in the middle of a song: sound returns, the position does not jump, the song still ends |
| `test/playback-chain.test.mjs` | the edges of a song: its last samples are heard at several tempos and pitches, pages and songs no longer needed are handed back, and the extra buffering after an underrun outlasts a seek |
| `test/param-changes.test.mjs` | parameters changing continuously while playing, with no clicks (energy above 8 kHz), level jumps or silent windows |
| `test/loop.test.mjs` | loop ranges that wrap in the playback thread: no click at the seam, positions cycle within the range |
| `test/loop-paged.test.mjs` | a loop across several pages of a song played page by page, with pages that arrive late: no gap and no underrun at the wrap |
| `test/formant-e2e.test.mjs` | formant settings given at creation and by message really change the output |
| `test/stereo-e2e.test.mjs` | identical left and right inputs come out identical; the compressor brings a loud tone down and leaves a quiet one alone; a four-channel source gets the formant on its vocal pair only |

Analysis:

| file | what it covers |
|---|---|
| `test/analysis.test.mjs` | loudness against BS.1770 reference values at three sample rates (weighting, gating, mono), `BeatGrid`, and two beat-detector rules (the cap on doubling, the caller's beats per bar on the second run) |

Run on their own, not part of `npm test`:

| command | what it covers |
|---|---|
| `npm run test:equivalence` (`test/wasm-equivalence.test.mjs`) | wasm against JS, see [above](#how-the-two-implementations-relate) |
| `npm run test:fingerprint` (`tools/engine-fingerprint.mjs --check`) | a bit-exact SHA-256 of the output of 21 cases × both implementations, 42 entries, checked against `test/fixtures/engine-fingerprint.json`. The cases: 10 tempo / pitch / formant settings at 48 kHz stereo, 96 kHz and 192 kHz, mono, a formant strength below 1, and three streaming runs with parameter changes and `reset()` on the way |

The fingerprint baseline was made on arm64 macOS. It must match to the bit after tidying code or editing comments, and is saved again (`node tools/engine-fingerprint.mjs --save`) only when the sound is meant to change.
