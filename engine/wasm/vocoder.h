// vocoder.h — the Pro engine's time-stretching core (C version, same algorithm as the JS pro-vocoder.js)
//
// A phase vocoder with "peak phase locking" and "transients handled by time centroid". For every Ha input samples
// the output advances Hs = ratio·Ha samples, with pitch unchanged.
//
//   phase vocoder         each bin's instantaneous frequency = nominal frequency + the wrapped deviation of the phase difference between two frames;
//                         the synthesis phase advances by instantaneous frequency × stretch ratio.   [Dolson 1986]
//   peak phase locking    synthesis phases are computed only for spectral peaks; the bins around a peak rotate by the same angle,
//                         keeping their phase relationship and avoiding "phasiness".            [Laroche & Dolson 1999]
//   transient handling    a second transform with "the window times a time ramp" gives each region's energy centroid within the window.
//                         A centroid near the newest end = a transient is entering the window: freeze the magnitudes first so it does not leak early;
//                         when it reaches the middle of the window, reset the phase to the analysis phase and paste it as is.  [Röbel 2003]
//   Full references: engine/DESIGN.md#references.
//
// With several channels, channel 0 (0.6L+0.4R in stereo) decides the peaks, classification and rotation angles; the other channels copy them,
// so the phase relationship between channels is unchanged.
#ifndef VOCODER_H
#define VOCODER_H
#include "fastmath.h"
#include "alloc.h"
#include "formant.h"

// ---------------------------------------------------------------- structural parameters (48 kHz baseline)
#define BASE_FRAME 4096           // window length; ×2 / ×4 at sample rates ≥ 64k / 128k, keeping time and frequency resolution the same
#define HISTORY_FRAMES 32         // length of the magnitude history (frames)
#define MAX_CHANNELS 8
#define MID_WEIGHT 0.6f           // stereo encoding: 0.6L ± 0.4R
#define SIDE_WEIGHT 0.4f

/** analysis hop: the longer the stretch the smaller the hop, so the synthesis side keeps enough overlap */
#define SMOOTH_STRETCH 7     // beyond this stretch the synthesis hop is kept within SMOOTH_HOP (reason and data: SMOOTH_STRETCH in engine/pro-vocoder.js)
#define SMOOTH_HOP 256
#define MAX_STRETCH 128      // maximum stretch (same as MAX_STRETCH in engine/pro-vocoder.js)
static inline int analysis_hop_for(double stretch) {
  if (stretch > SMOOTH_STRETCH) { int h = 1; while (h * 2 * stretch <= SMOOTH_HOP) h *= 2; return h; }
  return stretch <= 2.2 ? 512 : stretch <= 3.2 ? 256 : stretch <= 5.2 ? 128 : 64;
}
// Both analysis and synthesis windows are integer powers of a Hamming window (higher powers are more concentrated in time with lower sidelobes):
// the synthesis window uses power 4; the analysis window uses 4 when not stretching and 3 when stretching (slightly wider in time, more overlap).
#define SYNTHESIS_WINDOW_POWER 4
static inline int analysis_window_power(double stretch) { return stretch > 1 ? 3 : 4; }

// ---------------------------------------------------------------- region types
enum {
  STEADY = 0,         // steady: phase-locked rotation
  HOLD = 1,           // transient coming: magnitudes frozen, only the phase advances
  TRANSIENT = 2,      // transient arrived: phase reset
  STEADY_FAST = 3,    // steady, but compressed by more than 2×. Rebuilt like STEADY, only more likely to be kept when peaks are found in the next frame
};
static inline int was_transient_like(int t) { return t == TRANSIENT || t == STEADY_FAST; }

// ---------------------------------------------------------------- classification thresholds
// flux: a region's magnitude change relative to a few frames earlier, Σ(|X|−|X_old|)² / Σ|X_old|²
#define FLUX_STEADY_MAX 0.75      // at or below this: steady
#define FLUX_ATTACK_MIN 5.0       // above this with the energy already at the middle of the window: transient arrived
// centroid: a region's energy centroid in time within the window, −1 = oldest end, +1 = newest end. Thresholds scale with the hop (smaller hop → less movement per frame)
#define CENTROID_ARRIVING 0.2     // region centroid at or above this: energy is at the newest end and has not reached the middle yet
#define CENTROID_PASSED -0.1      // region centroid at or below this: it has passed the middle of the window
static inline double frame_centroid_arriving(double ratio) { return ratio >= 1.5 ? 0.25 : 0.225; }
// energy share used for whole-frame adjustment
#define TRANSIENT_SHARE 0.2
#define HOLD_SHARE 0.2
#define FAST_SHARE 0.4
#define FAST_RATIO 0.5            // below this stretch ratio (compressed more than 2×) steady regions are marked STEADY_FAST

#define TINY 1e-24                // starting value for energy sums, avoids division by zero
#define MIN_CHANGE 1e-14          // magnitude changes smaller than this are not counted in flux (numerical noise)
#define OWNER_BACKTRACK 3         // how many peaks to step back when finding the owner (see find_peaks (d))
#define DEFAULT_TRANSIENT_GAIN 1.0   // until engine/pro-engine-wasm.js sets the real value (transientGainFor), which it does right after every engine_set_ratios

typedef struct {
  int channels, scale, N, L;
  double sampleRate;
  FftF fft;                       // packed real spectrum: [DC, Nyquist, re1, im1, re2, im2, ...]

  // ---- per channel ----
  float* inputBlock[MAX_CHANNELS];      // written by the caller: the Ha new samples of this frame
  float* outputBlock[MAX_CHANNELS];     // read by the caller: the outputHop samples produced by this frame
  float* inputWindow[MAX_CHANNELS];     // the last N input samples
  float* spectrum[MAX_CHANNELS];        // analysis spectrum (already divided by N)
  float* magnitude[MAX_CHANNELS];
  float* heldMagnitude[MAX_CHANNELS];   // frozen magnitudes for HOLD regions
  float* overlapAdd[MAX_CHANNELS];

  // ---- channel 0's measurements, shared by all channels ----
  float *phase, *prevPhase;       // this / previous frame's analysis phase (other channels need no phase: they rotate the complex spectrum directly)
  float* synthPhase;              // previous frame's synthesis phase per bin
  float* phaseAdvance;            // the phase each bin really advanced over one analysis hop (= instantaneous frequency × Ha)
  float* timeCross;               // Re(X_t·X*): divided by |X|² it is the bin's energy centroid in time
  float* windowedFrame;           // windowed time-domain frame (used to find the attack point)
  float* history[HISTORY_FRAMES]; // magnitude history (ring)
  int historyHead;
  int32_t* home;                  // which bin each bin's instantaneous frequency falls on
  int32_t* candidates;
  int32_t* peaks;                 // peak bins, ascending; the first peakCount are valid
  int peakCount;
  int32_t* owner;                 // the peak each bin belongs to
  int32_t* regionType;            // indexed by peak bin
  int32_t* prevBinType;           // the region type each bin belonged to in the previous frame
  float* regionFlux;              // indexed by peak number
  float* regionCentroid;          // indexed by peak bin
  float* regionEnergy;            // indexed by peak number
  float *rotation, *rotationCos, *rotationSin;   // indexed by peak bin: synthesis phase − analysis phase
  int attackOffset;               // position of the attack point relative to the window centre in a transient frame (samples)
  int frameCount;
  int lastOutputHop;              // how far the output actually advanced after the previous frame's overlap-add (0 = no previous frame yet)
  // The synthesis hop should be Ha × stretch ratio, usually not an integer: the fraction dropped by rounding is accumulated, and the frame where it reaches one sample advances one more,
  // which averages exactly the requested stretch ratio (rounding down every frame would make pitched audio run fast by up to 0.2%). Explained in pro-vocoder.js
  double hopFraction, hopCarry;
  int outputHop;                  // how many samples this frame actually outputs (synthesisHop or synthesisHop + 1)

  // ---- work areas ----
  float *frameScratch, *synthSpectrum;

  // ---- values that depend on the stretch ratio (filled in vocoder_set_ratios) ----
  int analysisHop, synthesisHop;
  double ratio;                   // (Hs + hopFraction) / Ha: the stretch ratio in effect, averaged over the alternating hop
  int binLimit;                   // only process up to this bin; higher bins are zeroed
  double transientGain;           // gain compensation for transient frames (the formula is on the JS side in pro-engine-base.js; the value is passed in)
  float* expectedAdvance;         // 2π·k·Ha/N: nominal phase increment of bin k
  const float* analysisWindow;    // analysis window divided by N (FFT normalisation folded into the window)
  float* synthesisWindow;
  float *plainWindow[2], *scaledWindow[2];   // analysis windows: [0] = power 3, [1] = power 4
  double stat[3];                 // measure's result: [flux, centroid numerator, energy]
  float* windowProduct;
  float* timeRamp;                // ramp from −1 to +1
  float *windowSum, *windowNorm;  // overlap-add normalisation: window products accumulated at the synthesis hop / its reciprocal (only the first Hs are used)
  int windowSumCountdown;         // after a parameter change, how many more samples the normalisation table needs to update

  Formant formant;                // the envelope comes from channel 0's magnitude spectrum; the gain is multiplied into the output spectrum before overlap-add
} Vocoder;

static void hamming_power(float* w, int length, int power) {
  for (int i = 0; i < length; i++) {
    const double base = 0.53836 - 0.46164 * fm_cos((TWO_PI * i) / (length - 1));
    double v = base;
    for (int p = 1; p < power; p++) v *= base;
    w[i] = (float)v;
  }
}

/**
 * timeRatio  duration ratio (1 / tempo multiplier)
 * pitchRatio pitch ratio 2^(semitones/12). This stage only stretches time by timeRatio·pitchRatio; the pitch change is done by the engine's resampling afterwards.
 */
static void vocoder_set_ratios(Vocoder* v, double timeRatio, double pitchRatio) {
  const int N = v->N, L = v->L;
  const double stretch = fm_min(MAX_STRETCH, fm_max(1e-6, timeRatio * pitchRatio));
  const int Ha = v->analysisHop = analysis_hop_for(stretch) * v->scale;
  const double exactHop = Ha * stretch;
  const int Hs = v->synthesisHop = imax(1, (int)fm_floor(exactHop));       // nominal hop (rounded down); each frame actually uses outputHop
  v->hopFraction = exactHop > Hs && Hs + 1 <= N ? exactHop - Hs : 0;
  v->ratio = (Hs + v->hopFraction) / Ha;                                  // the stretch ratio actually in effect on average
  v->transientGain = DEFAULT_TRANSIENT_GAIN;

  const int which = analysis_window_power(stretch) - 3;
  const float *plain = v->plainWindow[which], *synthesis = v->synthesisWindow;
  v->analysisWindow = v->scaledWindow[which];
  for (int i = 0; i < N; i++) v->windowProduct[i] = plain[i] * synthesis[i];
  v->windowSumCountdown = L + Hs;

  for (int k = 0; k <= L; k++) v->expectedAdvance[k] = (float)((TWO_PI * k * Ha) / N);
  // resampling multiplies frequencies by pitchRatio: content above Nyquist/pitchRatio would only fold back, so it is not output at all
  v->binLimit = imin(L, (int)fm_trunc(L / pitchRatio));
}

static void vocoder_init(Vocoder* v, int channels, double sampleRate) {
  v->channels = channels;
  v->sampleRate = sampleRate;
  const int scale = v->scale = sampleRate < 64000 ? 1 : sampleRate < 128000 ? 2 : 4;
  const int N = v->N = BASE_FRAME * scale, L = v->L = N >> 1, bins = L + 1;
  fftf_init(&v->fft, N);
  for (int c = 0; c < channels; c++) {
    v->inputBlock[c] = ALLOC(float, N); v->outputBlock[c] = ALLOC(float, N);
    v->inputWindow[c] = ALLOC(float, N); v->spectrum[c] = ALLOC(float, N);
    v->magnitude[c] = ALLOC(float, bins + 4); v->heldMagnitude[c] = ALLOC(float, bins);
    v->overlapAdd[c] = ALLOC(float, N);
  }
  v->phase = ALLOC(float, bins + 4); v->prevPhase = ALLOC(float, bins + 4);
  v->synthPhase = ALLOC(float, bins); v->phaseAdvance = ALLOC(float, bins);
  v->timeCross = ALLOC(float, N); v->windowedFrame = ALLOC(float, N);
  for (int i = 0; i < HISTORY_FRAMES; i++) v->history[i] = ALLOC(float, bins);
  v->historyHead = 0;
  v->home = ALLOC(int32_t, bins); v->candidates = ALLOC(int32_t, bins); v->peaks = ALLOC(int32_t, bins);
  v->owner = ALLOC(int32_t, bins); v->regionType = ALLOC(int32_t, bins); v->prevBinType = ALLOC(int32_t, bins);
  v->regionFlux = ALLOC(float, bins); v->regionCentroid = ALLOC(float, bins); v->regionEnergy = ALLOC(float, bins);
  v->rotation = ALLOC(float, bins); v->rotationCos = ALLOC(float, bins); v->rotationSin = ALLOC(float, bins);
  v->peakCount = 0; v->attackOffset = 0; v->frameCount = 0; v->lastOutputHop = 0; v->hopCarry = 0;
  v->frameScratch = ALLOC(float, N); v->synthSpectrum = ALLOC(float, N);
  v->expectedAdvance = ALLOC(float, bins);
  v->synthesisWindow = ALLOC(float, N);
  hamming_power(v->synthesisWindow, N, SYNTHESIS_WINDOW_POWER);
  for (int i = 0; i < 2; i++) {
    v->plainWindow[i] = ALLOC(float, N); v->scaledWindow[i] = ALLOC(float, N);
    hamming_power(v->plainWindow[i], N, 3 + i);
    for (int j = 0; j < N; j++) v->scaledWindow[i][j] = v->plainWindow[i][j] / N;
  }
  v->windowProduct = ALLOC(float, N); v->timeRamp = ALLOC(float, N);
  for (int i = 0; i < N; i++) v->timeRamp[i] = (float)((double)i / L - 1);
  v->windowSum = ALLOC(float, N); v->windowNorm = ALLOC(float, N);
  formant_init(&v->formant, sampleRate, L);
  vocoder_set_ratios(v, 1, 1);
}

static void encode_mid_side(Vocoder* v) {
  float* restrict a = v->inputBlock[0];
  float* restrict b = v->inputBlock[1];
  for (int i = 0; i < v->analysisHop; i++) {
    const float mid = MID_WEIGHT * a[i], side = SIDE_WEIGHT * b[i];
    a[i] = mid + side;
    b[i] = mid - side;
  }
}

// ------------------------------------------------------------------ 1. analysis
/**
 * Centroid numerator: Re(X_t·X*), where X_t is the spectrum under "window × time ramp".
 * For one bin (or a summed group of bins), dividing by |X|² gives where that energy sits in the window, from −1 (oldest) to +1 (newest).
 * When called, frame is channel 0's freshly windowed frame (it is overwritten).
 */
static void measure_time_centroid(Vocoder* v, float* restrict frame) {
  const int L = v->L;
  const float* restrict ramp = v->timeRamp;
  const float* restrict spectrum = v->spectrum[0];
  float* cross = v->timeCross;
  copy_f32(v->windowedFrame, frame, v->N);
  for (int i = 0; i < L; i++) {
    frame[i] *= ramp[L + i];
    frame[L + i] *= ramp[i];
  }
  fftf_forward(&v->fft, frame, cross);
  for (int k = 1; k < L; k++) cross[k] = cross[2 * k] * spectrum[2 * k] + cross[2 * k + 1] * spectrum[2 * k + 1];
}

static void analyze(Vocoder* v, int ch) {
  const int N = v->N, L = v->L, Ha = v->analysisHop;
  float* restrict input = v->inputWindow[ch];
  float* restrict spectrum = v->spectrum[ch];
  float* restrict frame = v->frameScratch;

  copy_f32(input, input + Ha, N - Ha);
  copy_f32(input + N - Ha, v->inputBlock[ch], Ha);

  // Apply the window and rotate the window centre to index 0 (zero-phase window: the signal phase at the window centre is the bin phase).
  // The window is already divided by N, so the transform gives a normalised spectrum directly.
  const float* restrict window = v->analysisWindow;
  for (int i = 0; i < L; i++) {
    frame[i] = input[L + i] * window[L + i];
    frame[L + i] = input[i] * window[i];
  }
  fftf_forward(&v->fft, frame, spectrum);

  // magnitudes; channel 0 also needs phases (other channels do not)
  float* restrict mag = v->magnitude[ch];
  float* restrict phase = 0;
  if (ch == 0) {
    float* swap = v->prevPhase; v->prevPhase = v->phase; v->phase = swap;
    phase = v->phase;
  }
  int k = 1;
#ifdef __wasm_simd128__
  for (; k < 4; k++) {
    const float re = spectrum[2 * k], im = spectrum[2 * k + 1];
    mag[k] = fm_sqrtf(re * re + im * im);
    if (phase) phase[k] = fm_atan2f(im, re);
  }
  const v128_t zero = wasm_f32x4_splat(0), halfPi = wasm_f32x4_splat(1.57079632679f), pi = wasm_f32x4_splat(3.14159265359f);
  const v128_t signBit = wasm_i32x4_splat((int32_t)0x80000000);
  for (; k + 4 <= L; k += 4) {
    const v128_t lo = wasm_v128_load(spectrum + 2 * k), hi = wasm_v128_load(spectrum + 2 * k + 4);
    const v128_t re = wasm_i32x4_shuffle(lo, hi, 0, 2, 4, 6), im = wasm_i32x4_shuffle(lo, hi, 1, 3, 5, 7);
    wasm_v128_store(mag + k, wasm_f32x4_sqrt(wasm_f32x4_add(wasm_f32x4_mul(re, re), wasm_f32x4_mul(im, im))));
    if (!phase) continue;
    // atan2; method: see fm_atan2f in fastmath.h
    const v128_t ax = wasm_f32x4_abs(re), ay = wasm_f32x4_abs(im);
    const v128_t big = wasm_f32x4_max(ax, ay), small = wasm_f32x4_min(ax, ay);
    const v128_t a = wasm_v128_and(wasm_f32x4_div(small, big), wasm_f32x4_gt(big, zero)), s = wasm_f32x4_mul(a, a);
    v128_t p = wasm_f32x4_splat(ATAN_C8);
    p = wasm_f32x4_add(wasm_f32x4_mul(p, s), wasm_f32x4_splat(ATAN_C7));
    p = wasm_f32x4_add(wasm_f32x4_mul(p, s), wasm_f32x4_splat(ATAN_C6));
    p = wasm_f32x4_add(wasm_f32x4_mul(p, s), wasm_f32x4_splat(ATAN_C5));
    p = wasm_f32x4_add(wasm_f32x4_mul(p, s), wasm_f32x4_splat(ATAN_C4));
    p = wasm_f32x4_add(wasm_f32x4_mul(p, s), wasm_f32x4_splat(ATAN_C3));
    p = wasm_f32x4_add(wasm_f32x4_mul(p, s), wasm_f32x4_splat(ATAN_C2));
    p = wasm_f32x4_add(wasm_f32x4_mul(p, s), wasm_f32x4_splat(ATAN_C1));
    p = wasm_f32x4_add(wasm_f32x4_mul(p, s), wasm_f32x4_splat(ATAN_C0));
    v128_t r = wasm_f32x4_mul(p, a);
    r = wasm_v128_bitselect(wasm_f32x4_sub(halfPi, r), r, wasm_f32x4_gt(ay, ax));
    r = wasm_v128_bitselect(wasm_f32x4_sub(pi, r), r, wasm_f32x4_lt(re, zero));
    wasm_v128_store(phase + k, wasm_v128_xor(r, wasm_v128_and(im, signBit)));
  }
#endif
  for (; k < L; k++) {
    const float re = spectrum[2 * k], im = spectrum[2 * k + 1];
    mag[k] = fm_sqrtf(re * re + im * im);
    if (phase) phase[k] = fm_atan2f(im, re);
  }
  // DC and Nyquist are real bins; halve them so they match the other bins (for other bins |X_k| is half the sinusoid amplitude)
  mag[0] = fm_absf(spectrum[0]) * 0.5f;
  mag[L] = fm_absf(spectrum[1]) * 0.5f;
  if (ch == 0) { phase[0] = 0; phase[L] = 0; measure_time_centroid(v, frame); }
}

/** Each bin's true phase increment = nominal increment + wrapped deviation; also records this frame's magnitudes in the history.
 * Computed in double precision: the nominal increment can reach thousands of radians, and in single precision few significant digits would survive the wrap. */
static void measure_frequencies(Vocoder* v) {
  const int L = v->L;
  const float *phase = v->phase, *prev = v->prevPhase, *expected = v->expectedAdvance;
  float* advance = v->phaseAdvance;
  for (int k = 1; k < L; k++) {
    const double e = expected[k];
    advance[k] = (float)(e + princarg((double)phase[k] - prev[k] - e));
  }
  advance[0] = 0;
  v->historyHead = (v->historyHead + HISTORY_FRAMES - 1) % HISTORY_FRAMES;
  copy_f32(v->history[v->historyHead], v->magnitude[0], L + 1);
}

// ------------------------------------------------------------------ 2. peak finding
/**
 * Result: peaks[0..peakCount) are peak bins (ascending); owner[k] is the peak bin k belongs to (k < binLimit).
 *
 * Instead of looking for magnitude maxima it looks at instantaneous frequency: a sinusoid "pulls" the bins in its main lobe towards itself,
 * so bins below a peak read high and bins above read low, and the point where "high" turns to "not high" is the component's centre.
 * This is more robust for neighbouring components of similar magnitude and for amplitude modulation.
 */
static void find_peaks(Vocoder* v) {
  const int N = v->N, L = v->L, limit = v->binLimit;
  const float *mag = v->magnitude[0], *advance = v->phaseAdvance;
  const int32_t* prevType = v->prevBinType;
  int32_t *home = v->home, *cand = v->candidates, *peaks = v->peaks, *owner = v->owner;

  // (a) the bin of each instantaneous frequency
  const double binsPerRadian = N / (TWO_PI * v->analysisHop);
  for (int k = 0; k < limit; k++) {
    const int target = (int)fm_round(advance[k] * binsPerRadian);
    home[k] = target >= 1 ? imin(target, L - 1) : k;
  }

  // (b) Candidates. The lowest range does not have the frequency resolution to separate components, so all of it is candidates;
  //     above that only positions where the offset turns from positive to non-positive, plus bins that were in a transient region last frame (so the frames after a transient keep the same split)
  const int seedEnd = N >> 8;
  int nCand = 0;
  for (int k = 1; k < seedEnd; k++) cand[nCand++] = k;
  int prevOffset = 0;
  for (int k = seedEnd; k < limit; k++) {
    const int offset = home[k] - k;
    const int rising = k < 2 * seedEnd ? prevOffset >= 0 : prevOffset > 0;   // slightly looser conditions just next to the seed range
    if ((offset < 1 && rising) || was_transient_like(prevType[k])) cand[nCand++] = k;
    prevOffset = offset;
  }

  // (c) filtering, in three ranges
  const int lowEnd = L >> 5, midEnd = N >> 3;
  int count = 0, i = 0;

  // low range: keep every candidate
  while (i < nCand && cand[i] < lowEnd) peaks[count++] = cand[i++];

  // middle range: first give each candidate its range by instantaneous frequency; keep it only if its magnitude is not below both ends of the range
  if (i < nCand && cand[i] < midEnd) {
    // lower edge of the first candidate's range: go down from it until a bin's instantaneous frequency is closer to the previous peak
    const int first = cand[i], before = cand[i - 1];
    int edge = first;
    if (iabs(home[edge] - first) < iabs(home[edge] - before)) {
      while (edge > 0) {
        edge--;
        if (iabs(home[edge] - first) >= iabs(home[edge] - before)) break;
      }
    }
    int regionStart = edge + 1;
    for (; i < nCand && cand[i] < midEnd; i++) {
      const int c = cand[i], next = i + 1 < nCand ? cand[i + 1] : (1 << 30);
      // upper edge of the range: go up from it until a bin's instantaneous frequency is closer to the next candidate
      int upper = c;
      while (iabs(home[upper] - c) < iabs(home[upper] - next)) {
        if (upper >= L - 1) break;
        upper++;
        if (upper > limit - 2) break;
      }
      const int regionEnd = imin(limit - 2, upper - 1);
      if (mag[c] >= mag[regionStart] && mag[c] >= mag[regionEnd]) peaks[count++] = c;
      regionStart = regionEnd + 1;
    }
  }

  // high range: keep if not weaker than both neighbouring candidates; also keep ones that were in a transient region last frame
  for (; i < nCand; i++) {
    const int c = cand[i];
    const int weaker = (i + 1 < nCand && mag[cand[i + 1]] > mag[c]) || mag[cand[i - 1]] > mag[c];
    if (!weaker || was_transient_like(prevType[c])) peaks[count++] = c;
  }
  peaks[count - 1] = limit - 1;               // the last peak is always placed at the top of the processed range
  v->peakCount = count;

  // (d) Each bin belongs to the peak nearest its instantaneous frequency (ties go to the lower peak).
  //     The search starts OWNER_BACKTRACK peaks back from the previous bin's owner and only goes up:
  //     noise bins with erratic instantaneous frequencies therefore are not assigned to distant low peaks, and regions stay contiguous.
  //     Peaks are ascending, so "the nearest peak searching up from start" = max(start, the nearest peak overall):
  //     one pass first finds the nearest peak for every frequency (nearest, borrowing the candidate array), leaving one table lookup per bin.
  int32_t* nearest = cand;
  for (int target = 0, j = 0; target < L; target++) {
    while (j + 1 < count && iabs(target - peaks[j]) > iabs(target - peaks[j + 1])) j++;
    nearest[target] = j;
  }
  int start = 0;
  for (int k = 0; k < limit; k++) {
    const int j = imax(start, nearest[home[k]]);
    owner[k] = peaks[j];
    start = imax(0, j - OWNER_BACKTRACK);
  }
}

// ------------------------------------------------------------------ 3. classification
/** Gather statistics for bins [from, to) into v->stat: [flux, centroid numerator, energy]. old is the magnitude from a few frames earlier */
static void measure(Vocoder* v, int from, int to, const float* old) {
  const float *mag = v->magnitude[0], *cross = v->timeCross;
  double change = 0, oldEnergy = TINY, timeSum = 0, energy = TINY;
  for (int k = from; k < to; k++) {
    const double was = old[k], now = mag[k], d = (now - was) * (now - was);
    oldEnergy += was * was;
    if (d > MIN_CHANGE) change += d;
    timeSum += cross[k];
    energy += now * now;
  }
  v->stat[0] = change / oldEnergy;
  v->stat[1] = timeSum;
  v->stat[2] = energy;
}

static void retype(Vocoder* v, int from, int to) {
  for (int p = 0; p < v->peakCount; p++) if (v->regionType[v->peaks[p]] == from) v->regionType[v->peaks[p]] = to;
}

/**
 * Give each peak's region a type, using two measures:
 *   flux      magnitude change relative to about 1/4 window earlier. Small → steady.
 *   centroid  energy centroid in time within the window. Clearly towards the new end → a transient just entered the window (HOLD);
 *             already at the middle with a sharp change → transient arrived (TRANSIENT).
 * Then adjust once by the whole frame's energy shares, so transients within a frame are not handled piecemeal.
 */
static void classify(Vocoder* v) {
  const int N = v->N, Ha = v->analysisHop, limit = v->binLimit, count = v->peakCount, firstFrame = v->frameCount == 1;
  const double ratio = v->ratio;
  const float *mag = v->magnitude[0], *cross = v->timeCross;
  const int32_t *peaks = v->peaks, *owner = v->owner, *prevType = v->prevBinType;
  int32_t* type = v->regionType;
  float *flux = v->regionFlux, *centroid = v->regionCentroid, *energy = v->regionEnergy;
  // above 7× stretch this index wraps to a recent frame, on purpose (see the same line in pro-vocoder.js)
  const float* old = v->history[(v->historyHead + ((N / Ha) >> 2) + 1) % HISTORY_FRAMES];

  // the lowest range cannot separate components: the first several peaks share one set of statistics
  const int flatEnd = imax(1, N >> 8), shared = flatEnd - 2;
  const double* stat = v->stat;
  measure(v, 1, flatEnd, old);
  const double flatFlux = stat[0], flatTime = stat[1], flatEnergy = stat[2];
  double lowEnergy = 0;
  for (int k = 1; k <= flatEnd >> 1; k++) lowEnergy += (double)mag[k] * mag[k];
  for (int p = 0; p < shared; p++) {
    flux[p] = (float)flatFlux;
    centroid[peaks[p]] = (float)(flatTime / flatEnergy);
    energy[p] = (float)(lowEnergy / (flatEnd - 1));
  }
  // The remaining peaks each get their own statistics: split by bin order, moving to the next region at the first bin owned by a higher peak.
  // The last region extends up to Nyquist: deciding "is this frame a transient" looks at the full input spectrum,
  // even if the part above the processed range is not output later.
  double restEnergy = flatEnergy - lowEnergy, restTime = 0;
  for (int k = (flatEnd >> 1) + 1; k < flatEnd; k++) restTime += cross[k];
  for (int p = shared, k = shared; p < count; p++) {
    const int peak = peaks[p], from = k;
    if (p == count - 1) k = v->L;
    else while (k < limit && owner[k] <= peak) k++;
    measure(v, from, k, old);
    flux[p] = (float)stat[0];
    centroid[peak] = (float)(stat[1] / stat[2]);
    energy[p] = (float)stat[2];
    restEnergy += stat[2];
    restTime += stat[1];
  }
  const double totalEnergy = restEnergy + lowEnergy;
  const double frameCentroid = restTime / restEnergy;

  // with a small hop each frame moves only a little, so the centroid thresholds tighten proportionally
  const double hopFactor = fm_min(1, (double)Ha / (N >> 3));
  const double arriving = hopFactor * CENTROID_ARRIVING, passed = hopFactor * CENTROID_PASSED;
  const double frameArriving = frame_centroid_arriving(ratio);

  double transientEnergy = 0, holdEnergy = 0, fastEnergy = 0;
  int foundAttack = 0;
  type[0] = STEADY;
  for (int p = 0; p < count; p++) {
    const int peak = peaks[p], was = prevType[peak];
    const double c = centroid[peak];
    if (flux[p] <= FLUX_STEADY_MAX) {
      type[peak] = STEADY;
    } else if (c >= arriving || frameCentroid >= frameArriving) {
      // energy is still at the newest end of the window. The first frame has no history to freeze, so treat it as a transient directly
      type[peak] = firstFrame ? TRANSIENT : HOLD;
      holdEnergy += energy[p];
    } else if (c > passed || was == HOLD) {
      // at the middle of the window: a sharp enough change (or a freeze from the previous frame waiting for it) means the transient has arrived
      if ((flux[p] > FLUX_ATTACK_MIN && was != TRANSIENT) || was == HOLD) {
        type[peak] = TRANSIENT;
        transientEnergy += energy[p];
        foundAttack = 1;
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
  v->attackOffset = 0;
  if (foundAttack && !firstFrame) {
    const float* frame = v->windowedFrame;
    int at = 0;
    float best = -1;
    for (int i = 0; i < N; i++) {
      const float a = fm_absf(frame[i]);
      if (a > best) { best = a; at = i; }
    }
    v->attackOffset = at <= Ha ? at : at > N - Ha ? at - N : 0;
  }

  // whole-frame adjustment
  if (transientEnergy / totalEnergy > TRANSIENT_SHARE) retype(v, HOLD, TRANSIENT);   // transients hold a large enough share: treat the whole frame as a transient
  const int mostlyArriving = holdEnergy / totalEnergy > HOLD_SHARE && frameCentroid > arriving && holdEnergy > transientEnergy;
  if (mostlyArriving) retype(v, TRANSIENT, HOLD);                                    // most energy is still "coming": freeze the whole frame first
  else if (fastEnergy / totalEnergy > FAST_SHARE) retype(v, STEADY, STEADY_FAST);
}

// ------------------------------------------------------------------ 4. reconstruction
/**
 * Each peak's rotation angle = synthesis phase − analysis phase.
 * Synthesis phase = the bin's synthesis phase in the previous frame + true phase increment × stretch ratio; transient regions take the analysis phase directly (rotation 0).
 */
static void plan_rotations(Vocoder* v) {
  // The phase advance = instantaneous frequency × the distance between this frame and the previous one in the output. That distance is the synthesis hop used in the previous overlap-add,
  // which still has the old value in the frame where the stretch ratio has just changed; advancing by the new ratio would put this frame's output out of phase with the previous frames,
  // and they would cancel over the few tens of ms of overlap (heard as a stumble when adjusting parameters).
  const double ratio = (double)(v->lastOutputHop ? v->lastOutputHop : v->synthesisHop) / v->analysisHop;
  const float *phase = v->phase, *previous = v->synthPhase, *advance = v->phaseAdvance;
  for (int p = 0; p < v->peakCount; p++) {
    const int peak = v->peaks[p];
    const double angle = v->regionType[peak] == TRANSIENT ? 0 : princarg(previous[peak] + advance[peak] * ratio - phase[peak]);
    double s, c;
    fm_sincos(angle, &s, &c);
    v->rotation[peak] = (float)angle;
    v->rotationCos[peak] = (float)c;
    v->rotationSin[peak] = (float)s;
  }
}

/**
 * Build the output spectrum by region type. All three cases rotate / scale the complex spectrum directly, without going through "magnitude + phase and back",
 * so there are no per-bin trig functions here, and no phases are needed for the other channels.
 *
 * Two bookkeeping jobs are done in the same loop (a separate pass over the bins for each would not pay off):
 *   · channel 0: record each bin's synthesis phase for this frame, needed for the next frame's rotation angles;
 *   · last channel: store each bin's region type in prevBinType (it can only change after every channel has read the old value).
 */
static void synthesize(Vocoder* v, int ch) {
  const int limit = v->binLimit, leader = ch == 0, last = ch == v->channels - 1, N = v->N, L = v->L;
  const float *phase = v->phase, *rotation = v->rotation, *rotCos = v->rotationCos, *rotSin = v->rotationSin;
  const float *spectrum = v->spectrum[ch], *mag = v->magnitude[ch];
  float *synth = v->synthPhase, *held = v->heldMagnitude[ch], *out = v->synthSpectrum;
  const int32_t *owner = v->owner, *type = v->regionType;
  int32_t* prevType = v->prevBinType;
  const double gain = v->transientGain;

  // Per-bin phase for shifting a whole transient frame. The attack point is d samples from the window centre in the input and should be d·ratio after stretching;
  // shifting by d·(1 − ratio) samples = multiplying bin k by e^{i·k·φ}, φ = 2π·shift/N.
  // e^{i·k·φ} is obtained by multiplying bin by bin; in almost every frame φ = 0, and then it stays at 1
  const double shiftPhase = (TWO_PI * v->attackOffset * (1 - v->ratio)) / N;
  const int shifting = shiftPhase != 0;
  double stepSin = 0, stepCos = 1, shiftCos = 1, shiftSin = 0;
  if (shifting) fm_sincos(shiftPhase, &stepSin, &stepCos);

  zero_f32(out + 2 * limit, N - 2 * limit);
  out[0] = spectrum[0];                       // DC and Nyquist pass through unchanged
  out[1] = spectrum[1];
  for (int k = 1; k < limit; k++) {
    if (shifting) {
      const double c = shiftCos * stepCos - shiftSin * stepSin;
      shiftSin = shiftSin * stepCos + shiftCos * stepSin;
      shiftCos = c;
    }
    const int peak = owner[k], t = type[peak];
    const float re = spectrum[2 * k], im = spectrum[2 * k + 1];
    if (t == TRANSIENT) {
      // original spectrum (plus the shift) times the gain compensation: the phase is the analysis phase, which pastes the original waveform
      out[2 * k] = (float)(gain * (re * shiftCos - im * shiftSin));
      out[2 * k + 1] = (float)(gain * (im * shiftCos + re * shiftSin));
      if (leader) synth[k] = (float)(phase[k] + k * shiftPhase);
      if (last) prevType[k] = TRANSIENT;
      continue;
    }
    if (leader) synth[k] = phase[k] + rotation[peak];
    // rotate the original complex spectrum by an angle: the phase relationship between bins in the region is kept as is
    const float c = rotCos[peak], s = rotSin[peak];
    float outRe = re * c - im * s, outIm = im * c + re * s;
    if (t == HOLD) {
      // magnitudes replaced by the frozen old values, phases advance as usual: while a transient enters the window these frames keep outputting "the previous sound"
      const float m = mag[k];
      if (m > 0) { const float scale = held[k] / m; outRe *= scale; outIm *= scale; }
      else { outRe = held[k] * c; outIm = held[k] * s; }
    } else if (prevType[k] != TRANSIENT) {
      held[k] = mag[k];
    }
    out[2 * k] = outRe;
    out[2 * k + 1] = outIm;
    if (last) prevType[k] = t;
  }
  if (leader) for (int k = limit; k <= L; k++) synth[k] = phase[k];
}

/** Formant: update the envelope and gain from channel 0's magnitude spectrum.
 * When most of this frame's energy is in HOLD regions (output uses the frozen old magnitudes), skip the envelope update so the old sound keeps the old gain. */
static void update_formant(Vocoder* v) {
  const float* mag = v->magnitude[0];
  const int limit = v->binLimit;
  // almost no frame has HOLD regions: check the peaks first (a few hundred); if there are none, no per-bin statistics are needed
  int anyHold = 0;
  for (int p = 0; p < v->peakCount && !anyHold; p++) anyHold = v->regionType[v->peaks[p]] == HOLD;
  double total = 0, holding = 0;
  if (anyHold) {
    for (int k = 1; k < limit; k++) {
      const double p = (double)mag[k] * mag[k];
      total += p;
      if (v->regionType[v->owner[k]] == HOLD) holding += p;
    }
  }
  formant_update(&v->formant, mag, v->analysisHop / v->sampleRate, total > 0 && holding > 0.5 * total, limit);
}

// ------------------------------------------------------------------ 5. overlap-add
static void overlap_add(Vocoder* v, int ch) {
  const int N = v->N, L = v->L, Hs = v->outputHop;
  float* restrict work = v->synthSpectrum;

  if (v->formant.active) {
    const float* restrict g = v->formant.g;
    work[0] *= g[0];
    work[1] *= g[L];
    for (int k = 1; k < L; k++) { work[2 * k] *= g[k]; work[2 * k + 1] *= g[k]; }
  }
  fftf_inverse(&v->fft, work, work);

  // apply the synthesis window (rotating the window centre back) and accumulate
  float* restrict acc = v->overlapAdd[ch];
  const float* restrict window = v->synthesisWindow;
  for (int i = 0; i < L; i++) {
    acc[i] += work[L + i] * window[i];
    acc[L + i] += work[i] * window[L + i];
  }

  // Normalise: divide by the sum of "analysis window × synthesis window" overlapped at the synthesis hop.
  // This table accumulates online and settles again a little over one window length after a parameter change.
  float* restrict norm = v->windowNorm;
  // when the hop has a fraction the sum differs slightly every frame and never settles: always accumulate by actual position
  if (ch == 0 && (v->windowSumCountdown > -L || v->hopFraction > 0)) {
    float* restrict sum = v->windowSum;
    const float* restrict product = v->windowProduct;
    for (int i = 0; i < N; i++) sum[i] += product[i];
    for (int i = 0; i < Hs; i++) norm[i] = 1 / (sum[i] > 1e-5f ? sum[i] : 1e-5f);
    copy_f32(sum, sum + Hs, N - Hs);
    zero_f32(sum + N - Hs, Hs);
    if (v->windowSumCountdown > -L) v->windowSumCountdown -= Hs;
  }
  float* restrict output = v->outputBlock[ch];
  for (int i = 0; i < Hs; i++) output[i] = acc[i] * norm[i];
  copy_f32(acc, acc + Hs, N - Hs);
  zero_f32(acc + N - Hs, Hs);
}

/** Process one frame: inputBlock[ch][0..Ha) → outputBlock[ch][0..outputHop) */
static void vocoder_frame(Vocoder* v) {
  // how many samples this frame outputs: one more whenever the accumulated fraction reaches a sample
  int hop = v->synthesisHop;
  v->hopCarry += v->hopFraction;
  if (v->hopCarry >= 1) { v->hopCarry -= 1; hop++; }
  v->outputHop = hop;
  if (v->channels == 2) encode_mid_side(v);
  for (int ch = 0; ch < v->channels; ch++) analyze(v, ch);

  // everything below is decided by channel 0 and shared by all channels
  v->frameCount++;
  measure_frequencies(v);
  find_peaks(v);
  classify(v);
  plan_rotations(v);
  if (v->formant.a != 1) update_formant(v);
  else if (v->formant.haveEnv) formant_forget(&v->formant);

  for (int ch = 0; ch < v->channels; ch++) {
    synthesize(v, ch);
    overlap_add(v, ch);
  }
  v->lastOutputHop = v->outputHop;
}

#endif
