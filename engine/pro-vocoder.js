// pro-vocoder.js — the Pro engine's time-stretching core
//
// A phase vocoder with "peak phase locking" and "transients handled by time centroid". For every Ha input samples
// the output advances Hs = ratio·Ha samples, with pitch unchanged. Each part is a standard technique from the literature:
//
//   phase vocoder         each bin's instantaneous frequency = nominal frequency + the wrapped deviation of the phase difference between two frames;
//                         the synthesis phase advances by instantaneous frequency × stretch ratio.   [Dolson 1986]
//   peak phase locking    synthesis phases are computed only for spectral peaks; the bins around a peak rotate by the same angle,
//                         keeping their phase relationship and avoiding "phasiness".            [Laroche & Dolson 1999]
//   transient handling    a second transform with "the window times a time ramp" gives each region's energy centroid within the window.
//                         A centroid near the newest end = a transient is entering the window: freeze the magnitudes first so it does not leak early;
//                         when it reaches the middle of the window, reset the phase to the analysis phase and paste it as is.  [Röbel 2003]
//
//   [Dolson 1986]           M. Dolson, "The phase vocoder: a tutorial", Computer Music Journal 10(4).
//   [Laroche & Dolson 1999] "Improved phase vocoder time-scale modification of audio", IEEE Trans. SAP 7(3).
//   [Röbel 2003]            A. Röbel, "A new approach to transient processing in the phase vocoder", DAFx-03.
//
// With several channels, channel 0 (0.6L+0.4R in stereo) decides the peaks, classification and rotation angles; the other channels copy them,
// so the phase relationship between channels is unchanged.
//
// The wasm build (wasm/vocoder.h) mirrors this file section by section; change both together when changing the algorithm.
import { FastFFT } from "./fft.js?v=1";
import { transientGainFor } from "./pro-engine-base.js?v=1";
import { EnvFormant } from "./formant-env.js?v=1";

const TWO_PI = 2 * Math.PI, INV_TWO_PI = 1 / TWO_PI;
/** wrap a phase to [−π, π] */
const princarg = (x) => x - TWO_PI * Math.round(x * INV_TWO_PI);

// ---------------------------------------------------------------- structural parameters (48 kHz baseline)
const BASE_FRAME = 4096;          // window length; ×2 / ×4 at sample rates ≥ 64k / 128k, keeping time and frequency resolution the same
const HISTORY_FRAMES = 32;        // length of the magnitude history (frames)
const MID_WEIGHT = 0.6, SIDE_WEIGHT = 0.4;   // stereo encoding: 0.6L ± 0.4R

/** analysis hop: the longer the stretch the smaller the hop, so the synthesis side keeps enough overlap */
// Beyond this stretch (×0.15 tempo without pitch change = 6.67×, only slower than that counts): keep the synthesis hop within SMOOTH_HOP (analysis hop = the largest power of two that does).
// Without this limit the synthesis hop here can reach a quarter of the window (914 samples at ×0.07): neighbouring frames overlap too little, and stretched transients like drum hits
// sound once per frame, chopped up and buzzing at the frame rate. Measured on a stretched noise burst as "envelope autocorrelation at one frame":
// 0.41–0.59 for hops of 640–914, 0.00–0.03 within 256 (the same as no such modulation). The cost is several times more frames per second in this range (only when very slow).
// Below 7× nothing changes. wasm/vocoder.h has the same two numbers
const SMOOTH_STRETCH = 7, SMOOTH_HOP = 256;
const MAX_STRETCH = 128;      // maximum stretch: ×0.05 tempo (20×) plus two octaves up (×4) = 80, with a little margin. wasm/vocoder.h has the same number
function analysisHopFor(stretch) {
  if (stretch > SMOOTH_STRETCH) { let h = 1; while (h * 2 * stretch <= SMOOTH_HOP) h *= 2; return h; }
  return stretch <= 2.2 ? 512 : stretch <= 3.2 ? 256 : stretch <= 5.2 ? 128 : 64;
}

/**
 * Both analysis and synthesis windows are integer powers of a Hamming window (higher powers are more concentrated in time with lower sidelobes):
 * the synthesis window uses power 4; the analysis window uses 4 when not stretching and 3 when stretching (slightly wider in time, more overlap).
 */
const SYNTHESIS_WINDOW_POWER = 4;
const analysisWindowPower = (stretch) => (stretch > 1 ? 3 : 4);
function hammingPower(length, power) {
  const w = new Float32Array(length);
  for (let i = 0; i < length; i++) w[i] = Math.pow(0.53836 - 0.46164 * Math.cos((TWO_PI * i) / (length - 1)), power);
  return w;
}

// ---------------------------------------------------------------- region types
const STEADY = 0;         // steady: phase-locked rotation
const HOLD = 1;           // transient coming: magnitudes frozen, only the phase advances
const TRANSIENT = 2;      // transient arrived: phase reset
const STEADY_FAST = 3;    // steady, but compressed by more than 2×. Rebuilt like STEADY, only more likely to be kept when peaks are found in the next frame
const wasTransientLike = (t) => t === TRANSIENT || t === STEADY_FAST;

// ---------------------------------------------------------------- classification thresholds
// flux: a region's magnitude change relative to a few frames earlier, Σ(|X|−|X_old|)² / Σ|X_old|²
const FLUX_STEADY_MAX = 0.75;       // at or below this: steady
const FLUX_ATTACK_MIN = 5.0;        // above this with the energy already at the middle of the window: transient arrived
// centroid: a region's energy centroid in time within the window, −1 = oldest end, +1 = newest end. Thresholds scale with the hop (smaller hop → less movement per frame)
const CENTROID_ARRIVING = 0.2;      // region centroid at or above this: energy is at the newest end and has not reached the middle yet
const CENTROID_PASSED = -0.1;       // region centroid at or below this: it has passed the middle of the window
const frameCentroidArriving = (ratio) => (ratio >= 1.5 ? 0.25 : 0.225);   // whole-frame centroid at or above this: the whole frame counts as "coming"
// energy share used for whole-frame adjustment
const TRANSIENT_SHARE = 0.2, HOLD_SHARE = 0.2, FAST_SHARE = 0.4;
const FAST_RATIO = 0.5;             // below this stretch ratio (compressed more than 2×) steady regions are marked STEADY_FAST

const TINY = 1e-24;                 // starting value for energy sums, avoids division by zero
const MIN_CHANGE = 1e-14;           // magnitude changes smaller than this are not counted in flux (numerical noise)
const OWNER_BACKTRACK = 3;          // how many peaks to step back when finding the owner (see _findPeaks (d))

const perChannel = (channels, make) => Array.from({ length: channels }, make);

export class PhaseVocoder {
  constructor(channels, sampleRate) {
    this.channels = channels;
    this.sampleRate = sampleRate;
    const scale = this.scale = sampleRate < 64000 ? 1 : sampleRate < 128000 ? 2 : 4;
    const N = this.frameSize = BASE_FRAME * scale;
    const L = this.halfSize = N >> 1;
    const bins = L + 1;
    this.fft = new FastFFT(N);       // packed real spectrum: [DC, Nyquist, re1, im1, re2, im2, ...]

    // ---- per channel ----
    this.inputBlock = perChannel(channels, () => new Float32Array(N));       // written by the caller: the Ha new samples of this frame
    this.outputBlock = perChannel(channels, () => new Float32Array(N));      // read by the caller: the outputHop samples produced by this frame
    this.inputWindow = perChannel(channels, () => new Float32Array(N));      // the last N input samples
    this.spectrum = perChannel(channels, () => new Float32Array(N));         // analysis spectrum (already divided by N)
    this.magnitude = perChannel(channels, () => new Float32Array(bins));
    this.heldMagnitude = perChannel(channels, () => new Float32Array(bins)); // frozen magnitudes for HOLD regions
    this.overlapAdd = perChannel(channels, () => new Float32Array(N));

    // ---- channel 0's measurements, shared by all channels ----
    this.phase = new Float32Array(bins);           // this frame's analysis phase (other channels need no phase: they rotate the complex spectrum directly)
    this.prevPhase = new Float32Array(bins);       // previous frame's analysis phase
    this.synthPhase = new Float32Array(bins);      // previous frame's synthesis phase per bin
    this.phaseAdvance = new Float32Array(bins);    // the phase each bin really advanced over one analysis hop (= instantaneous frequency × Ha)
    this.timeCross = new Float32Array(N);          // Re(X_t·X*): divided by |X|² it is the bin's energy centroid in time
    this.windowedFrame = new Float32Array(N);      // windowed time-domain frame (used to find the attack point)
    this.history = Array.from({ length: HISTORY_FRAMES }, () => new Float32Array(bins)); // magnitude history (ring)
    this.historyHead = 0;
    this.home = new Int32Array(bins);              // which bin each bin's instantaneous frequency falls on
    this.candidates = new Int32Array(bins);
    this.peaks = new Int32Array(bins);             // peak bins, ascending; the first peakCount are valid
    this.peakCount = 0;
    this.owner = new Int32Array(bins);             // the peak each bin belongs to
    this.regionType = new Int32Array(bins);        // indexed by peak bin
    this.prevBinType = new Int32Array(bins);       // the region type each bin belonged to in the previous frame
    this.regionFlux = new Float32Array(bins);      // indexed by peak number
    this.regionCentroid = new Float32Array(bins);  // indexed by peak bin
    this.regionEnergy = new Float32Array(bins);    // indexed by peak number
    this.rotation = new Float32Array(bins);        // indexed by peak bin: synthesis phase − analysis phase
    this.rotationCos = new Float32Array(bins);
    this.rotationSin = new Float32Array(bins);
    this.attackOffset = 0;                         // position of the attack point relative to the window centre in a transient frame (samples)
    this.frameCount = 0;
    this.lastOutputHop = 0;                        // how far the output actually advanced after the previous frame's overlap-add (0 = no previous frame yet)
    // The synthesis hop should be Ha × stretch ratio, usually not an integer. Rounding down every frame would make the actual stretch ratio slightly smaller than requested;
    // the resampling ratio for pitch is exact, so pitched audio would run fast by up to 0.2% (3 semitones up: 0.14% fast, 86 ms per minute).
    // So the fraction dropped by rounding is accumulated (hopCarry), and the frame where it reaches one sample advances one more: the hop alternates between Hs and Hs + 1 and averages exactly the requested value.
    // Phase advance already uses "how far the previous frame really moved" (lastOutputHop), and the normalisation table accumulates online by actual position, so an alternating hop needs nothing else.
    this.hopFraction = 0;                          // fractional part of Ha × stretch ratio
    this.hopCarry = 0;                             // accumulated fraction (0..1)
    this.outputHop = 512 * scale;                  // how many samples this frame actually outputs (synthesisHop or synthesisHop + 1)

    // ---- work areas ----
    this.frameScratch = new Float32Array(N);
    this.synthSpectrum = new Float32Array(N);

    // ---- values that depend on the stretch ratio (filled in setRatios) ----
    this.analysisHop = 512 * scale;
    this.synthesisHop = 512 * scale;
    this.ratio = 1;                                // (Hs + hopFraction) / Ha: the stretch ratio in effect, averaged over the alternating hop
    this.binLimit = L;                             // only process up to this bin; higher bins are zeroed
    this.transientGain = 1;
    this.expectedAdvance = new Float32Array(bins); // 2π·k·Ha/N: nominal phase increment of bin k
    this.analysisWindow = null;                    // analysis window divided by N (FFT normalisation folded into the window)
    this.synthesisWindow = hammingPower(N, SYNTHESIS_WINDOW_POWER);
    this.analysisWindows = new Map();              // power → { plain, scaled }
    this.stat = new Float64Array(3);               // _measure's result: [flux, centroid numerator, energy]
    this.windowProduct = new Float32Array(N);
    this.timeRamp = new Float32Array(N);           // ramp from −1 to +1
    for (let i = 0; i < N; i++) this.timeRamp[i] = i / L - 1;
    this.windowSum = new Float32Array(N);          // overlap-add normalisation: window products accumulated at the synthesis hop
    this.windowNorm = new Float32Array(N);         // its reciprocal (only the first Hs are used)
    this.windowSumCountdown = 0;                   // after a parameter change, how many more samples the normalisation table needs to update

    // formant: the envelope comes from channel 0's magnitude spectrum; the gain is multiplied into the output spectrum before overlap-add (see formant-env.js)
    this.formant = new EnvFormant({ sampleRate, L });
  }

  /**
   * @param timeRatio  duration ratio (1 / tempo multiplier)
   * @param pitchRatio pitch ratio 2^(semitones/12). This stage only stretches time by timeRatio·pitchRatio;
   *                   the pitch change is done by the engine's resampling afterwards.
   */
  setRatios(timeRatio, pitchRatio) {
    const N = this.frameSize, L = this.halfSize;
    const stretch = Math.min(MAX_STRETCH, Math.max(1e-6, timeRatio * pitchRatio));
    const Ha = this.analysisHop = analysisHopFor(stretch) * this.scale;
    const exactHop = Ha * stretch;
    const Hs = this.synthesisHop = Math.max(1, Math.floor(exactHop));       // nominal hop (rounded down); each frame actually uses outputHop
    this.hopFraction = exactHop > Hs && Hs + 1 <= N ? exactHop - Hs : 0;
    this.ratio = (Hs + this.hopFraction) / Ha;                             // the stretch ratio actually in effect on average
    this.transientGain = transientGainFor(this.scale, Ha, Hs);

    const power = analysisWindowPower(stretch);
    if (!this.analysisWindows.has(power)) {
      const plain = hammingPower(N, power);
      this.analysisWindows.set(power, { plain, scaled: plain.map((w) => w / N) });
    }
    const { plain, scaled } = this.analysisWindows.get(power), synthesis = this.synthesisWindow;
    this.analysisWindow = scaled;
    for (let i = 0; i < N; i++) this.windowProduct[i] = plain[i] * synthesis[i];
    this.windowSumCountdown = L + Hs;

    for (let k = 0; k <= L; k++) this.expectedAdvance[k] = (TWO_PI * k * Ha) / N;
    // resampling multiplies frequencies by pitchRatio: content above Nyquist/pitchRatio would only fold back, so it is not output at all
    this.binLimit = Math.min(L, Math.trunc(L / pitchRatio));
  }

  /** Process one frame: inputBlock[ch][0..Ha) → outputBlock[ch][0..outputHop) */
  frame() {
    // how many samples this frame outputs: one more whenever the accumulated fraction reaches a sample (see the note in the constructor)
    let hop = this.synthesisHop;
    this.hopCarry += this.hopFraction;
    if (this.hopCarry >= 1) { this.hopCarry -= 1; hop++; }
    this.outputHop = hop;
    if (this.channels === 2) this._encodeMidSide();
    for (let ch = 0; ch < this.channels; ch++) this._analyze(ch);

    // everything below is decided by channel 0 and shared by all channels
    this.frameCount++;
    this._measureFrequencies();
    this._findPeaks();
    this._classify();
    this._planRotations();
    if (this.formant.a !== 1) this._updateFormant();
    else if (this.formant.haveEnv) this.formant.forget();

    for (let ch = 0; ch < this.channels; ch++) {
      this._synthesize(ch);
      this._overlapAdd(ch);
    }
    this.lastOutputHop = this.outputHop;
  }

  _encodeMidSide() {
    const a = this.inputBlock[0], b = this.inputBlock[1];
    for (let i = 0; i < this.analysisHop; i++) {
      const mid = MID_WEIGHT * a[i], side = SIDE_WEIGHT * b[i];
      a[i] = mid + side;
      b[i] = mid - side;
    }
  }

  // ------------------------------------------------------------------ 1. analysis
  _analyze(ch) {
    const N = this.frameSize, L = this.halfSize, Ha = this.analysisHop;
    const input = this.inputWindow[ch], spectrum = this.spectrum[ch], frame = this.frameScratch;

    input.copyWithin(0, Ha, N);
    input.set(this.inputBlock[ch].subarray(0, Ha), N - Ha);

    // Apply the window and rotate the window centre to index 0 (zero-phase window: the signal phase at the window centre is the bin phase).
    // The window is already divided by N, so the transform gives a normalised spectrum directly.
    const window = this.analysisWindow;
    for (let i = 0; i < L; i++) {
      frame[i] = input[L + i] * window[L + i];
      frame[L + i] = input[i] * window[i];
    }
    this.fft.packedForward(frame, spectrum);

    const mag = this.magnitude[ch];
    for (let k = 1; k < L; k++) {
      const re = spectrum[2 * k], im = spectrum[2 * k + 1];
      mag[k] = Math.sqrt(re * re + im * im);
    }
    // DC and Nyquist are real bins; halve them so they match the other bins (for other bins |X_k| is half the sinusoid amplitude)
    mag[0] = Math.abs(spectrum[0]) * 0.5;
    mag[L] = Math.abs(spectrum[1]) * 0.5;

    if (ch === 0) {
      // only channel 0 needs phases (atan2 is one of the most expensive per-bin operations in a frame)
      const phase = this.phase;
      this.prevPhase.set(phase);
      for (let k = 1; k < L; k++) phase[k] = Math.atan2(spectrum[2 * k + 1], spectrum[2 * k]);
      this._measureTimeCentroid(frame);
    }
  }

  /**
   * Centroid numerator: Re(X_t·X*), where X_t is the spectrum under "window × time ramp".
   * For one bin (or a summed group of bins), dividing by |X|² gives where that energy sits in the window, from −1 (oldest) to +1 (newest).
   * When called, frame is channel 0's freshly windowed frame (it is overwritten).
   */
  _measureTimeCentroid(frame) {
    const L = this.halfSize, ramp = this.timeRamp, cross = this.timeCross, spectrum = this.spectrum[0];
    this.windowedFrame.set(frame);
    for (let i = 0; i < L; i++) {
      frame[i] *= ramp[L + i];
      frame[L + i] *= ramp[i];
    }
    this.fft.packedForward(frame, cross);
    for (let k = 1; k < L; k++) cross[k] = cross[2 * k] * spectrum[2 * k] + cross[2 * k + 1] * spectrum[2 * k + 1];
  }

  /** each bin's true phase increment = nominal increment + wrapped deviation; also records this frame's magnitudes in the history */
  _measureFrequencies() {
    const L = this.halfSize, phase = this.phase, prev = this.prevPhase;
    const expected = this.expectedAdvance, advance = this.phaseAdvance;
    for (let k = 1; k < L; k++) advance[k] = expected[k] + princarg(phase[k] - prev[k] - expected[k]);
    advance[0] = 0;
    this.historyHead = (this.historyHead + HISTORY_FRAMES - 1) % HISTORY_FRAMES;
    this.history[this.historyHead].set(this.magnitude[0]);
  }

  // ------------------------------------------------------------------ 2. peak finding
  /**
   * Result: peaks[0..peakCount) are peak bins (ascending); owner[k] is the peak bin k belongs to (k < binLimit).
   *
   * Instead of looking for magnitude maxima it looks at instantaneous frequency: a sinusoid "pulls" the bins in its main lobe towards itself,
   * so bins below a peak read high and bins above read low, and the point where "high" turns to "not high" is the component's centre.
   * This is more robust for neighbouring components of similar magnitude and for amplitude modulation.
   */
  _findPeaks() {
    const N = this.frameSize, L = this.halfSize, limit = this.binLimit;
    const mag = this.magnitude[0], advance = this.phaseAdvance, prevType = this.prevBinType;
    const home = this.home, cand = this.candidates, peaks = this.peaks, owner = this.owner;

    // (a) the bin of each instantaneous frequency
    const binsPerRadian = N / (TWO_PI * this.analysisHop);
    for (let k = 0; k < limit; k++) {
      const target = Math.round(advance[k] * binsPerRadian);
      home[k] = target >= 1 ? Math.min(target, L - 1) : k;
    }

    // (b) Candidates. The lowest range does not have the frequency resolution to separate components, so all of it is candidates;
    //     above that only positions where the offset turns from positive to non-positive, plus bins that were in a transient region last frame (so the frames after a transient keep the same split)
    const seedEnd = N >> 8;
    let nCand = 0;
    for (let k = 1; k < seedEnd; k++) cand[nCand++] = k;
    let prevOffset = 0;
    for (let k = seedEnd; k < limit; k++) {
      const offset = home[k] - k;
      const rising = k < 2 * seedEnd ? prevOffset >= 0 : prevOffset > 0;   // slightly looser conditions just next to the seed range
      if ((offset < 1 && rising) || wasTransientLike(prevType[k])) cand[nCand++] = k;
      prevOffset = offset;
    }

    // (c) filtering, in three ranges
    const lowEnd = L >> 5, midEnd = N >> 3;
    let count = 0, i = 0;

    // low range: keep every candidate
    while (i < nCand && cand[i] < lowEnd) peaks[count++] = cand[i++];

    // middle range: first give each candidate its range by instantaneous frequency; keep it only if its magnitude is not below both ends of the range
    if (i < nCand && cand[i] < midEnd) {
      // lower edge of the first candidate's range: go down from it until a bin's instantaneous frequency is closer to the previous peak
      const first = cand[i], before = cand[i - 1];
      let edge = first;
      if (Math.abs(home[edge] - first) < Math.abs(home[edge] - before)) {
        while (edge > 0) {
          edge--;
          if (Math.abs(home[edge] - first) >= Math.abs(home[edge] - before)) break;
        }
      }
      let regionStart = edge + 1;
      for (; i < nCand && cand[i] < midEnd; i++) {
        const c = cand[i], next = i + 1 < nCand ? cand[i + 1] : Infinity;
        // upper edge of the range: go up from it until a bin's instantaneous frequency is closer to the next candidate
        let upper = c;
        while (Math.abs(home[upper] - c) < Math.abs(home[upper] - next)) {
          if (upper >= L - 1) break;
          upper++;
          if (upper > limit - 2) break;
        }
        const regionEnd = Math.min(limit - 2, upper - 1);
        if (mag[c] >= mag[regionStart] && mag[c] >= mag[regionEnd]) peaks[count++] = c;
        regionStart = regionEnd + 1;
      }
    }

    // high range: keep if not weaker than both neighbouring candidates; also keep ones that were in a transient region last frame
    for (; i < nCand; i++) {
      const c = cand[i];
      const weaker = (i + 1 < nCand && mag[cand[i + 1]] > mag[c]) || mag[cand[i - 1]] > mag[c];
      if (!weaker || wasTransientLike(prevType[c])) peaks[count++] = c;
    }
    peaks[count - 1] = limit - 1;               // the last peak is always placed at the top of the processed range
    this.peakCount = count;

    // (d) Each bin belongs to the peak nearest its instantaneous frequency (ties go to the lower peak).
    //     The search starts OWNER_BACKTRACK peaks back from the previous bin's owner and only goes up:
    //     noise bins with erratic instantaneous frequencies therefore are not assigned to distant low peaks, and regions stay contiguous.
    let start = 0;
    for (let k = 0; k < limit; k++) {
      const target = home[k];
      let j = start;
      while (j + 1 < count && Math.abs(target - peaks[j]) > Math.abs(target - peaks[j + 1])) j++;
      owner[k] = peaks[j];
      start = Math.max(0, j - OWNER_BACKTRACK);
    }
  }

  // ------------------------------------------------------------------ 3. classification
  /**
   * Give each peak's region a type, using two measures:
   *   flux      magnitude change relative to about 1/4 window earlier. Small → steady.
   *   centroid  energy centroid in time within the window. Clearly towards the new end → a transient just entered the window (HOLD);
   *             already at the middle with a sharp change → transient arrived (TRANSIENT).
   * Then adjust once by the whole frame's energy shares, so transients within a frame are not handled piecemeal.
   */
  _classify() {
    const N = this.frameSize, Ha = this.analysisHop, ratio = this.ratio, limit = this.binLimit;
    const mag = this.magnitude[0], cross = this.timeCross;
    const peaks = this.peaks, owner = this.owner, type = this.regionType, prevType = this.prevBinType;
    const flux = this.regionFlux, centroid = this.regionCentroid, energy = this.regionEnergy;
    const count = this.peakCount, firstFrame = this.frameCount === 1;
    // Above 7× stretch the analysis hop is so small that a quarter window is more frames back than the history holds, and the index wraps to a recent frame:
    // the comparison is then with a frame that already contains the sound, the flux stays small, and long stretches come out smoother. With a history long
    // enough to reach the quarter window, attacks in very long stretches repeat more audibly: HISTORY_FRAMES is this short on purpose.
    const old = this.history[(this.historyHead + ((N / Ha) >> 2) + 1) % HISTORY_FRAMES];

    // the lowest range cannot separate components: the first several peaks share one set of statistics
    const flatEnd = Math.max(1, N >> 8), shared = flatEnd - 2;
    const stat = this.stat;
    this._measure(1, flatEnd, old);
    const flatFlux = stat[0], flatTime = stat[1], flatEnergy = stat[2];
    let lowEnergy = 0;
    for (let k = 1; k <= flatEnd >> 1; k++) lowEnergy += mag[k] * mag[k];
    for (let p = 0; p < shared; p++) {
      flux[p] = flatFlux;
      centroid[peaks[p]] = flatTime / flatEnergy;
      energy[p] = lowEnergy / (flatEnd - 1);
    }
    // The remaining peaks each get their own statistics: split by bin order, moving to the next region at the first bin owned by a higher peak.
    // The last region extends up to Nyquist: deciding "is this frame a transient" looks at the full input spectrum,
    // even if the part above the processed range is not output later.
    let restEnergy = flatEnergy - lowEnergy, restTime = 0;
    for (let k = (flatEnd >> 1) + 1; k < flatEnd; k++) restTime += cross[k];
    for (let p = shared, k = shared; p < count; p++) {
      const peak = peaks[p], from = k;
      if (p === count - 1) k = this.halfSize;
      else while (k < limit && owner[k] <= peak) k++;
      this._measure(from, k, old);
      flux[p] = stat[0];
      centroid[peak] = stat[1] / stat[2];
      energy[p] = stat[2];
      restEnergy += stat[2];
      restTime += stat[1];
    }
    const totalEnergy = restEnergy + lowEnergy;
    const frameCentroid = restTime / restEnergy;

    // with a small hop each frame moves only a little, so the centroid thresholds tighten proportionally
    const hopFactor = Math.min(1, Ha / (N >> 3));
    const arriving = hopFactor * CENTROID_ARRIVING, passed = hopFactor * CENTROID_PASSED;
    const frameArriving = frameCentroidArriving(ratio);

    let transientEnergy = 0, holdEnergy = 0, fastEnergy = 0, foundAttack = false;
    type[0] = STEADY;
    for (let p = 0; p < count; p++) {
      const peak = peaks[p], c = centroid[peak], was = prevType[peak];
      if (flux[p] <= FLUX_STEADY_MAX) {
        type[peak] = STEADY;
      } else if (c >= arriving || frameCentroid >= frameArriving) {
        // energy is still at the newest end of the window. The first frame has no history to freeze, so treat it as a transient directly
        type[peak] = firstFrame ? TRANSIENT : HOLD;
        holdEnergy += energy[p];
      } else if (c > passed || was === HOLD) {
        // at the middle of the window: a sharp enough change (or a freeze from the previous frame waiting for it) means the transient has arrived
        if ((flux[p] > FLUX_ATTACK_MIN && was !== TRANSIENT) || was === HOLD) {
          type[peak] = TRANSIENT;
          transientEnergy += energy[p];
          foundAttack = true;
        } else type[peak] = STEADY;
      } else if (ratio >= FAST_RATIO) {
        type[peak] = firstFrame ? TRANSIENT : STEADY;
      } else {
        type[peak] = STEADY_FAST;
        fastEnergy += energy[p];
      }
    }

    // Attack point: the sample with the largest absolute value in the windowed frame; it only counts if it is within one hop of the window centre.
    // (index 0 of windowedFrame is the window centre; the second half is negative time)
    this.attackOffset = 0;
    if (foundAttack && !firstFrame) {
      const frame = this.windowedFrame;
      let at = 0, best = -Infinity;
      for (let i = 0; i < N; i++) {
        const v = Math.abs(frame[i]);
        if (v > best) { best = v; at = i; }
      }
      this.attackOffset = at <= Ha ? at : at > N - Ha ? at - N : 0;
    }

    // whole-frame adjustment
    const retype = (from, to) => { for (let p = 0; p < count; p++) if (type[peaks[p]] === from) type[peaks[p]] = to; };
    if (transientEnergy / totalEnergy > TRANSIENT_SHARE) retype(HOLD, TRANSIENT);    // transients hold a large enough share: treat the whole frame as a transient
    const mostlyArriving = holdEnergy / totalEnergy > HOLD_SHARE && frameCentroid > arriving && holdEnergy > transientEnergy;
    if (mostlyArriving) retype(TRANSIENT, HOLD);                                     // most energy is still "coming": freeze the whole frame first
    else if (fastEnergy / totalEnergy > FAST_SHARE) retype(STEADY, STEADY_FAST);
  }

  /** Gather statistics for bins [from, to) into this.stat: [flux, centroid numerator, energy]. old is the magnitude from a few frames earlier */
  _measure(from, to, old) {
    const mag = this.magnitude[0], cross = this.timeCross;
    let change = 0, oldEnergy = TINY, timeSum = 0, energy = TINY;
    for (let k = from; k < to; k++) {
      const was = old[k], now = mag[k], d = (now - was) * (now - was);
      oldEnergy += was * was;
      if (d > MIN_CHANGE) change += d;
      timeSum += cross[k];
      energy += now * now;
    }
    const stat = this.stat;
    stat[0] = change / oldEnergy;
    stat[1] = timeSum;
    stat[2] = energy;
  }

  // ------------------------------------------------------------------ 4. reconstruction
  /**
   * Each peak's rotation angle = synthesis phase − analysis phase.
   * Synthesis phase = the bin's synthesis phase in the previous frame + true phase increment × stretch ratio; transient regions take the analysis phase directly (rotation 0).
   */
  _planRotations() {
    const peaks = this.peaks, type = this.regionType;
    // The phase advance = instantaneous frequency × the distance between this frame and the previous one in the output. That distance is the synthesis hop used in the previous overlap-add,
    // which still has the old value in the frame where the stretch ratio has just changed; advancing by the new ratio would put this frame's output out of phase with the previous frames,
    // and they would cancel over the few tens of ms of overlap (heard as a stumble when adjusting parameters).
    const ratio = (this.lastOutputHop || this.synthesisHop) / this.analysisHop;
    const phase = this.phase, previous = this.synthPhase, advance = this.phaseAdvance;
    for (let p = 0; p < this.peakCount; p++) {
      const peak = peaks[p];
      const angle = type[peak] === TRANSIENT ? 0 : princarg(previous[peak] + advance[peak] * ratio - phase[peak]);
      this.rotation[peak] = angle;
      this.rotationCos[peak] = Math.cos(angle);
      this.rotationSin[peak] = Math.sin(angle);
    }
  }

  /**
   * Per-bin phase for shifting a whole transient frame. The attack point is d samples from the window centre in the input and should be d·ratio after stretching;
   * shifting by d·(1 − ratio) samples = multiplying bin k by e^{i·k·φ}, φ = 2π·shift/N.
   */
  _transientShiftPhase() {
    return (TWO_PI * this.attackOffset * (1 - this.ratio)) / this.frameSize;
  }

  /**
   * Build the output spectrum by region type. All three cases rotate / scale the complex spectrum directly, without going through "magnitude + phase and back",
   * so there are no per-bin trig functions here, and no phases are needed for the other channels.
   *
   * Two bookkeeping jobs are done in the same loop (a separate pass over the bins for each would not pay off):
   *   · channel 0: record each bin's synthesis phase for this frame, needed for the next frame's rotation angles;
   *   · last channel: store each bin's region type in prevBinType (it can only change after every channel has read the old value).
   */
  _synthesize(ch) {
    const limit = this.binLimit, leader = ch === 0, last = ch === this.channels - 1;
    const phase = this.phase, synth = this.synthPhase, rotation = this.rotation;
    const spectrum = this.spectrum[ch], mag = this.magnitude[ch], held = this.heldMagnitude[ch];
    const owner = this.owner, type = this.regionType, prevType = this.prevBinType;
    const rotCos = this.rotationCos, rotSin = this.rotationSin;
    const out = this.synthSpectrum, gain = this.transientGain;

    // obtained by multiplying e^{i·k·φ} bin by bin; in almost every frame φ = 0, and then it stays at 1
    const shiftPhase = this._transientShiftPhase(), shifting = shiftPhase !== 0;
    const stepCos = Math.cos(shiftPhase), stepSin = Math.sin(shiftPhase);
    let shiftCos = 1, shiftSin = 0;

    out.fill(0);
    out[0] = spectrum[0];                       // DC and Nyquist pass through unchanged
    out[1] = spectrum[1];
    for (let k = 1; k < limit; k++) {
      if (shifting) {
        const c = shiftCos * stepCos - shiftSin * stepSin;
        shiftSin = shiftSin * stepCos + shiftCos * stepSin;
        shiftCos = c;
      }
      const peak = owner[k], t = type[peak], re = spectrum[2 * k], im = spectrum[2 * k + 1];
      if (t === TRANSIENT) {
        // original spectrum (plus the shift) times the gain compensation: the phase is the analysis phase, which pastes the original waveform
        out[2 * k] = gain * (re * shiftCos - im * shiftSin);
        out[2 * k + 1] = gain * (im * shiftCos + re * shiftSin);
        if (leader) synth[k] = phase[k] + k * shiftPhase;
        if (last) prevType[k] = TRANSIENT;
        continue;
      }
      if (leader) synth[k] = phase[k] + rotation[peak];
      // rotate the original complex spectrum by an angle: the phase relationship between bins in the region is kept as is
      const c = rotCos[peak], s = rotSin[peak];
      let outRe = re * c - im * s, outIm = im * c + re * s;
      if (t === HOLD) {
        // magnitudes replaced by the frozen old values, phases advance as usual: while a transient enters the window these frames keep outputting "the previous sound"
        const m = mag[k];
        if (m > 0) { const scale = held[k] / m; outRe *= scale; outIm *= scale; }
        else { outRe = held[k] * c; outIm = held[k] * s; }
      } else if (prevType[k] !== TRANSIENT) {
        held[k] = mag[k];
      }
      out[2 * k] = outRe;
      out[2 * k + 1] = outIm;
      if (last) prevType[k] = t;
    }
    if (leader) for (let k = limit; k <= this.halfSize; k++) synth[k] = phase[k];
  }

  /** Formant: update the envelope and gain from channel 0's magnitude spectrum.
   * When most of this frame's energy is in HOLD regions (output uses the frozen old magnitudes), skip the envelope update so the old sound keeps the old gain. */
  _updateFormant() {
    const mag = this.magnitude[0], limit = this.binLimit, owner = this.owner, type = this.regionType;
    let total = 0, holding = 0;
    for (let k = 1; k < limit; k++) {
      const p = mag[k] * mag[k];
      total += p;
      if (type[owner[k]] === HOLD) holding += p;
    }
    this.formant.update(mag, this.analysisHop / this.sampleRate, total > 0 && holding > 0.5 * total, limit);
  }

  // ------------------------------------------------------------------ 5. overlap-add
  _overlapAdd(ch) {
    const N = this.frameSize, L = this.halfSize, Hs = this.outputHop;
    const work = this.synthSpectrum;

    if (this.formant.active) {
      const g = this.formant.g;
      work[0] *= g[0];
      work[1] *= g[L];
      for (let k = 1; k < L; k++) { work[2 * k] *= g[k]; work[2 * k + 1] *= g[k]; }
    }
    this.fft.packedInverse(work, work);

    // apply the synthesis window (rotating the window centre back) and accumulate
    const acc = this.overlapAdd[ch], window = this.synthesisWindow;
    for (let i = 0; i < L; i++) {
      acc[i] += work[L + i] * window[i];
      acc[L + i] += work[i] * window[L + i];
    }

    // Normalise: divide by the sum of "analysis window × synthesis window" overlapped at the synthesis hop.
    // This table accumulates online and settles again a little over one window length after a parameter change.
    // When the hop has a fraction (alternating between two values) the sum differs slightly every frame and never settles: always accumulate by actual position
    if (ch === 0 && (this.windowSumCountdown > -L || this.hopFraction > 0)) {
      const sum = this.windowSum, norm = this.windowNorm, product = this.windowProduct;
      for (let i = 0; i < N; i++) sum[i] += product[i];
      for (let i = 0; i < Hs; i++) norm[i] = 1 / Math.max(sum[i], 1e-5);
      sum.copyWithin(0, Hs, N);
      sum.fill(0, N - Hs);
      if (this.windowSumCountdown > -L) this.windowSumCountdown -= Hs;
    }
    const norm = this.windowNorm;
    for (let i = 0; i < Hs; i++) acc[i] *= norm[i];

    this.outputBlock[ch].set(acc.subarray(0, Hs));
    acc.copyWithin(0, Hs, N);
    acc.fill(0, N - Hs);
  }
}
