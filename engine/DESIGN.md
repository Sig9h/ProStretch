# Pro engine design notes

These notes answer one question: where does every choice and every number in the engine come from, and why that one.
The code itself (`pro-vocoder.js` / `wasm/vocoder.h`) is the only authority; this file explains, it does not prescribe.
Everything marked "measured" can be rerun with the scripts listed at the end.

Each item is marked with how well it is supported:

- **Derived**: follows from the literature or a few lines of algebra
- **Measured**: no formula, but backed by a repeatable experiment
- **Empirical**: a set value, neither derived nor backed by a repeatable experiment here; all that can be said is what it controls and what moving it does

## 0. Overall approach

The goal is "change tempo without changing pitch, change pitch without changing tempo"; both share one time-stretching core:

    input → the vocoder stretches time by timeRatio × pitchRatio (pitch unchanged)
          → resampled by pitchRatio (pitch changes, and the length returns to timeRatio) → output

Time stretching uses a phase vocoder [Dolson 1986]. A plain phase vocoder has two well-known faults, and most of the engine's code deals with them:

1. **Phasiness**: each bin advances its phase on its own, so the phase relationship of one partial across neighbouring bins is scattered.
   The remedy is peak phase locking [Laroche & Dolson 1999] (§2, §4).
2. **Smeared transients**: a drum hit is a spike in the window; after stretching the bins' phases no longer line up, and the spike becomes a blur.
   The remedy is detecting transients by temporal centroid and resetting the phase when they reach the middle of the window [Röbel 2003] (§3, §5).

## 1. Window and hop

**Window length 4096 (48 kHz). Derived.** The frequency resolution is 11.7 Hz, enough to separate neighbouring partials in the bass (adjacent harmonics of E1 = 41 Hz are 3.5 bins apart);
in time it is 85 ms. At sample rates ≥ 64 kHz / 128 kHz the window is ×2 / ×4, keeping both time and frequency resolution the same, so every limit below written in "bins"
(`N >> 8`, `L >> 5`, `N >> 3`) corresponds to the same number of hertz at every sample rate.

**Window shape: an integer power of a Hamming window (synthesis 4th; analysis 4th when not stretching, 3rd when stretching). Measured.**
An 85 ms window is too long for transients. Raising a Hamming window to a power narrows its effective width in time without changing the window length (so the frequency grid stays the same):

| window | −6 dB width | end points | equivalent noise bandwidth |
|---|---|---|---|
| Hamming | 44.9 ms | −22 dB | 1.37 bins |
| Hamming³ | 26.8 ms | −67 dB | 2.19 |
| Hamming⁴ | 23.3 ms | −89 dB | 2.50 |
| analysis × synthesis (³×⁴ / ⁴×⁴) | 17.7 / 16.5 ms | < −150 dB | — |

In other words: bins are still 11.7 Hz apart (useful for finding peaks and measuring instantaneous frequency), while each frame effectively only "sees" and "writes" the middle dozen or so milliseconds,
and the smearing before and after a transient (pre-echo) is held within that width. The cost is a wider main lobe (2.5 bins), which is why §2 finds peaks by instantaneous frequency rather than magnitude maxima.
With the end points below −67 dB, the two ends of the window need no further treatment.
When stretching, the analysis window uses the 3rd power: slightly wider, so neighbouring frames share more of the signal, and the measured phase increments are steadier.

**The analysis hop steps with the stretch ratio (512 / 256 / 128 / 64). Derived + measured.**
Once the window is narrower, the synthesis hop it tolerates is smaller too. The ripple of the sum of window products overlapped at the synthesis hop is:

| synthesis hop | N/12 | N/8 | N/5.33 | N/4 | N/3.64 | N/3 |
|---|---|---|---|---|---|---|
| ⁴×⁴ | 0.000 dB | 0.001 | 0.69 | 4.2 | 6.3 | 12.2 |
| ³×⁴ | 0.000 | 0.000 | 0.37 | 3.0 | 4.8 | 9.9 |

The ripple itself is divided out by the normalisation table (§6), but a large ripple means that at some output instants only one frame is "speaking", and components that are incoherent from frame to frame (noise, stretched transients)
rise and fall at the frame rate. For stretch ratios from 1 to 7 the stepping rule keeps the synthesis hop between 0.081 and 0.275 of the window length; when compressing it only has the upper bound, and above 7 it is at most 0.0625:

| stretch ratio | analysis hop | synthesis hop / window length |
|---|---|---|
| ≤ 2.2 | 512 | ≤ 0.275 |
| 2.2 – 3.2 | 256 | 0.137 – 0.200 |
| 3.2 – 5.2 | 128 | 0.100 – 0.163 |
| 5.2 – 7 | 64 | 0.081 – 0.109 |
| > 7 | the largest power of 2 keeping the synthesis hop ≤ 256 | ≤ 0.0625 |

The reason for the last step: above 7×, staying with an analysis hop of 64 would let the synthesis hop reach a quarter of the window, and a stretched drum hit would sound once per frame.
Measured as "the envelope's autocorrelation at a lag of one frame": 0.41–0.59 for hops of 640–914, and 0.00–0.03 once kept within 256.
The step boundaries (2.2 / 3.2 / 5.2) are **empirical**: raising them saves computation at the cost of a little more frame-rate modulation; lowering them does the opposite.

**The fractional part of the synthesis hop. Derived.** Synthesis hop = analysis hop × stretch ratio, generally not an integer. Rounding alone would make the actual stretch ratio too small,
while the resampling ratio is exact, so pitch-shifted sound would run faster than it should (0.14% fast at +3 semitones). Instead the fractions are accumulated, and the frame where they add up to a whole sample moves one sample further,
which averages out exactly; phases advance by "how far the previous frame actually moved", and the normalisation table accumulates at actual positions, so nothing else needs to cooperate.

## 2. Finding peaks and dividing regions

Phase locking first needs to answer "which bins belong to the same partial". [Laroche & Dolson 1999] find peaks as local magnitude maxima,
with the stretch between neighbouring minima as one region. A different criterion is used here. **Derived.**

A steady sine makes every bin in its main lobe measure the same instantaneous frequency: its own. So each bin's instantaneous frequency is converted into "which bin it lands on" (`home[k]`):
bins below a partial have `home > k`, bins above have `home < k`, and where it turns from positive to non-positive is the partial's centre; each bin belongs to the peak nearest its `home`.
Compared with magnitude maxima, this criterion's advantage matches exactly the cost in §1: with the powered window the main lobes are wide and neighbouring partials' lobes overlap, possibly forming a single bump in magnitude,
while in instantaneous frequency there are still two centres of attraction; magnitude fluctuations from amplitude modulation and vibrato do not conjure up extra peaks either.

This happens in two steps. First come the candidates: the centres found as above, and, in the seed region at the very bottom of the spectrum, every bin.
Then the candidates are filtered, by a different rule in each of three bands. The limits are **empirical**, for these reasons (`N` is the window length and `L = N/2` the number of bins):

| range | limit (48 kHz) | treatment | why |
|---|---|---|---|
| seed region (the bottom of the low band) | < `N >> 8` = 16 bins (187 Hz) | every bin is a candidate | partials are closer than the main lobe width and cannot be separated; bin by bin amounts to a plain vocoder, and low frequencies are the least prone to phasiness anyway |
| low band | < `L >> 5` = 64 bins (750 Hz) | all candidates kept | the fundamental and first few harmonics are here: better too many than missing one |
| middle band | < `N >> 3` = 512 bins (6 kHz) | a candidate is kept only if its magnitude is not below both ends of its domain | removes false peaks from chance zero crossings of the instantaneous frequency, with the domain set by instantaneous frequency rather than magnitude |
| high band | above | kept only if not weaker than its two neighbouring candidates | high frequencies are mostly noise with erratic instantaneous frequency; only the cheapest filtering |

Two more rules:

- Bins that were part of a transient in the previous frame are still candidates in this frame, and in the low and high bands they are also kept (the low band keeps every candidate;
  the high band keeps them even next to a stronger neighbour). The frames after a transient therefore keep the same fine division there, and the phase relationships the reset created
  are not immediately broken up by "merging into another peak". In the middle band they go through the magnitude test like any other candidate.
- When finding owners, the search starts 3 peaks back from the previous bin's owner (`OWNER_BACKTRACK`) and only goes upward. A noise bin's instantaneous frequency may point far away;
  this way it is assigned to a nearby peak at most, and regions stay contiguous.

## 3. Transient detection

**Temporal centroid. Derived.** The core quantity of [Röbel 2003]: the temporal centroid within the window of a stretch of spectrum's energy

    t̄ = Re( Σ X_t(k) · X*(k) ) / Σ |X(k)|²

where `X_t` is the spectrum under "window × time ramp" (one more FFT). The ramp runs from −1 to +1, so t̄ = −1 is the oldest end of the window, +1 the newest, and 0 the centre.
A steady signal's centroid is near 0; a drum hit that has just entered the window has a clearly positive centroid, which falls back as it moves to the middle of the window. It does not depend on magnitude: soft hits are detected just as well.

**Plus a measure of change (flux). Empirical.** The centroid alone would also take a crescendo for a transient. So the change in magnitude from about a quarter window earlier is looked at as well,
`Σ(|X|−|X_old|)² / Σ|X_old|²`: up to 0.75 always counts as steady; only above 5.0 can it count as "transient arrived". A quarter window is about the effective width of the window product (§1),
that is, "the last frame not containing this transient".
Above 7× stretch the quarter window lies more frames back than the 32 the history keeps, and the reference wraps to a recent frame, so the flux stays small there.
This is on purpose: with a history long enough to reach the quarter window, attacks in very long stretches repeat more audibly (judged by ear at ×0.10, ×0.12, and ×0.25 with +12 semitones).

**Three states. Derived (structure) + empirical (thresholds).** For each peak's region:

| state | condition | action |
|---|---|---|
| steady | small flux | phase-locked rotation (§4) |
| imminent (HOLD) | large flux, centroid ≥ 0.2 (or frame centroid ≥ 0.225 / 0.25) | magnitudes frozen at their values before the transient entered the window, phases advance as usual |
| arrived (TRANSIENT) | centroid back between −0.1 and 0.2, and flux > 5.0 or the previous frame was HOLD | phases reset to the analysis phases (§5) |

HOLD is an addition to the paper. The paper only says "reset when the transient reaches the window centre"; but while the transient is still at the new end of the window its energy is already in the spectrum,
and outputting it the usual way gives pre-echo. Freezing the magnitudes lets those frames keep outputting "the sound before", and the transient is pasted in all at once when it reaches the middle.

Thresholds tighten with the hop (`hopFactor = min(1, Ha / (N/8))`): with small hops the centroid moves only a little per frame, and the same thresholds would keep HOLD going for too many frames.

**A vote over the whole frame. Empirical.** With each region deciding on its own, a drum hit might be "arrived" in half the bands and still "imminent" in the other half, and come out scattered.
So it is unified once more by energy share: arrived energy above 20% → the imminent regions arrive too; imminent above 20%, the frame centroid still new, and more than the arrived → everything is frozen first.

**The special case of compressing by more than 2 (STEADY_FAST). Empirical.** When the synthesis hop is less than half the analysis hop, frames are packed tightly in the output,
and regions with a large flux whose centroid has already passed the middle of the window are marked STEADY_FAST: rebuilt like steady ones, except that the next frame keeps the same division when finding peaks.
When such regions hold more than 40% of the frame's energy, the frame's steady regions are marked the same way.

## 4. Rebuilding steady frames

**Derived.** For each peak: synthesis phase = the bin's synthesis phase in the previous frame + instantaneous frequency × the distance between this frame and the previous one in the output [Dolson 1986];
rotation angle = synthesis phase − analysis phase. Every bin in the peak's region rotates by the same angle [the identity phase locking of Laroche & Dolson 1999],
so the phase relationships inside the region are exactly those of the input: this is precisely where "no phasiness" comes from.

In the implementation the complex spectrum is rotated directly (multiplied by e^{iθ}), without going through "magnitude + phase and back": one sin / cos per peak, and only multiplications per bin.

- The "distance" is the synthesis hop **actually** used when the previous frame was overlapped. If the frame right after a change of stretch ratio advanced at the new ratio, it would be out of phase with the earlier frames,
  cancelling against them over the tens of milliseconds of overlap, heard as a stumble when adjusting parameters.
- **Stereo. Derived.** Peaks, classification and rotation angles are computed on one reference channel only, and the other channel copies the same rotation angles, so the phase difference between channels is kept as it is (the stereo image does not drift).
  The reference channel is 0.6L + 0.4R and the other 0.6L − 0.4R: the weights are unequal so that purely out-of-phase content (L = −R) does not cancel to zero in the reference channel;
  equal-weight M/S finds no peaks at all on such signals. The two numbers 0.6 / 0.4 themselves are **empirical**.
- Bins above Nyquist / pitchRatio are not output: in the resampling that follows they would only fold back.

## 5. Rebuilding transients and gain compensation

**Reset. Derived.** In the arrival frame, bins in transient regions use the analysis phase directly (rotation angle 0): this pastes that bit of the original waveform into the output as it is [Röbel 2003].
Later frames advance on from that phase, so "the same transient" each of them sees lands at the same place in the output and adds coherently.

**Position correction. Derived.** In the reset frame the transient is generally not exactly at the window centre but d samples from it; after stretching it should be d × stretch ratio from it.
The missing d(1 − stretch ratio) samples are made up with a linear phase (bin k multiplied by e^{ikφ}, accumulated bin by bin). d is the windowed frame's sample of largest absolute value, and counts only within one hop of the centre.

**Gain compensation. Measured / empirical.** The frames before the reset frame do not contain this transient (in HOLD they output the old sound), so the overlapped transient comes out weaker than a steady sound would.
[Röbel 2003, §2.1] suggests raising the reset bins by 50%. Under the paper's setting this can be computed: with a Hann analysis window × Hann synthesis window, a hop of N/8 and the transient at the window centre,
"the window weight of all frames ÷ the window weight of the frames containing the transient" is exactly 3/2.

Neither the engine's windows nor its hops are the paper's setting, so 50% cannot be used directly. Instead there is a curve depending only on synthesis hop / window length
(`transientGainFor`, a cubic polynomial of ln gain in ln(window length / synthesis hop)):

| synthesis hop / window length | 0.081 | 0.125 | 0.1875 | 0.275 |
|---|---|---|---|---|
| gain | 2.14 | 1.50 | 1.167 | 1.03 |

- At 1/8 it is 1.50, agreeing with the paper.
- Extending the paper's method by window weights to the windows here (Hamming³ × Hamming⁴, or other combinations) does not give this curve: it is off by 0.5–1.9 dB.
  A possible reason: the window-weight method assumes every frame after the transient pastes it whole at the same place, while in fact later frames are advanced by phase and only approximately aligned (not verified separately).
- Direct calibration comes closer: an isolated noise hit goes through the vocoder with the gain set to 1, and the weakening of the energy in the first 2 ms after the onset is measured (`tools/transient-gain-calibrate.mjs`).
  At analysis hops of 512 (stretch ratio 1–2.2) and 64 (stretch ratio 6–7) the calibrated gain is within 0.75 dB of the curve;
  in the two middle steps (256, 128) the calibrated values are 1–7 dB above the curve: there a drum hit arrives across several frames, and measuring "the first 2 ms after the onset" is itself unstable.

So the standing of this curve is: **its shape has a physical reason (the smaller the hop, the more frames without the transient, the more to make up), at 1/8 it is backed by the literature and the algebra, and the rest is empirical calibration.**
When compressing (synthesis hop < analysis hop) the value at stretch ratio 1 is used, and beyond the calibrated range at either end the end values are held.

## 6. Overlap-add and normalisation

**Derived.** After the synthesis window, frames are overlap-added and divided by "the sum of analysis window × synthesis window overlapped at the synthesis hop". This normalisation table is not precomputed but accumulated online along with the output:
after a parameter change it settles in a little over one window length; when the hop has a fractional part (§1) the sum differs slightly every frame, so it simply keeps accumulating at actual positions.
The windows therefore need not satisfy the COLA condition, and the window shape and hop can each be chosen by the considerations in §1.

## 7. Formants

The method is explained at the start of `formant-env.js`: the envelope is taken from the analysis spectrum of the original signal (harmonic peak interpolation, then an all-pole fit on a mel axis),
it is smoothed in time before the fit and along the mel axis after it, and the gain is g(f) = E(f·a)/E(f), derived there.

**The smoothing along the mel axis trades formant accuracy for less flanging.** In a mix the fit follows the strongest partials of the moment, whichever instrument they belong to, so E(f·a)/E(f) is a comb of peaks and dips that is redrawn all the time and multiplies every instrument.
The width, a raised cosine over ±10 of the 257 points, is **empirical**: a wider one flanges less and blurs the formants more. Measured with and without it:

| | without | with |
|---|---|---|
| change of the gain's fine structure within 200 ms, four sung passages at ±7 semitones | 3.2–3.9 dB | 2.5–3.0 dB |
| error of a single synthetic vowel's harmonics, pitch +5 / −5 with formants kept (`tools/formant-truth.mjs`) | 2.0 / 3.3 dB | 2.7 / 4.0 dB |

A gain that does not move at all brings the first row to 0.2–0.6 dB, so the smoothing reduces the effect and does not remove it.

Two points concern the vocoder:

- **HOLD frames keep the old envelope.** A frame with more than half of its energy in HOLD regions does not update the envelope: it outputs the frozen old sound and should keep the gain that belongs to it.
- **A bypass drops the envelope.** While the stage is bypassed (formants off, or the pitch and formant shifts cancelling, a = 1) no envelope is measured, so what the stage holds describes the sound from before the bypass.
  The first frame that passes bypassed therefore drops it (`forget` in `formant-env.js`, `formant_forget` in `wasm/formant.h`). When the stage comes back, the estimate starts from the sound of that moment, exactly as in a new engine, instead of shaping the new sound with the gain curve of an old one until the smoothing catches up.

## 8. Two implementations

The JS version is the reference, and the wasm version (`wasm/`) matches it section by section; both change together when the algorithm changes. They differ only in numerical detail (single-precision FFT, polynomial approximations of atan2 / exp);
see "How the two implementations relate" in [README.md](README.md#how-the-two-implementations-relate).

## How to confirm nothing broke

- `npm run test:fingerprint` (`node tools/engine-fingerprint.mjs --check`): fingerprints, bit by bit, the output of 21 cases × both implementations (42 entries) and compares with `test/fixtures/engine-fingerprint.json`.
  The cases are 10 parameter sets at 48 kHz stereo, 96 kHz and 192 kHz, mono, a formant strength below 1, and three streaming runs with parameter changes and `reset()`.
  When only tidying code or editing comments, it must match to the bit. When the algorithm really changes, do an A/B listening test on real songs first, then `--save` to update the baseline.
- `npm run test:equivalence`: the wasm implementation against the JS one, by spectrum, short-term level and overall level, and step by step in streaming (see [README.md](README.md#how-the-two-implementations-relate)).
- `npm test`: the engine's own behaviour in both implementations (lengths, pitch, argument handling, `reset()`), and the whole playback chain around it; the list is in [README.md](README.md#tests).

## Repeatable experiments

| what | script |
|---|---|
| transient gain calibration (§5) | `tools/transient-gain-calibrate.mjs` |
| output fingerprint | `tools/engine-fingerprint.mjs` |
| performance | `tools/bench.mjs` |
| formant evaluation | `tools/formant-shift-check.mjs`, `tools/formant-truth.mjs` (both measure with `tools/formant-measure.mjs`) |

The two tables in §1 (window widths, overlap ripple) are computed directly from the definitions: window = (0.53836 − 0.46164·cos(2πi/(N−1)))^p, N = 4096.

## References

- M. Dolson, "The phase vocoder: a tutorial", *Computer Music Journal* 10(4), 1986.
- J. Laroche, M. Dolson, "Improved phase vocoder time-scale modification of audio", *IEEE Trans. Speech and Audio Processing* 7(3), 1999.
- A. Röbel, "A new approach to transient processing in the phase vocoder", *Proc. DAFx-03*, 2003.
- D. Giannoulis, M. Massberg, J. D. Reiss, "Digital dynamic range compressor design—a tutorial and analysis", *J. Audio Eng. Soc.* 60(6), 2012 (the output compressor `compressor.js` and the look-ahead limiter `lookahead-limiter.js`).
- M. van Herk, "A fast algorithm for local minimum and maximum filters on rectangular and octagonal kernels", *Pattern Recognition Letters* 13(7), 1992; J. Gil, M. Werman, "Computing 2-D min, median, and max filters", *IEEE Trans. PAMI* 15(5), 1993 (the sliding maximum in `formant-env.js`).
