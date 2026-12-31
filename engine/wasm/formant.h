// formant.h — formants (envelope shifting on the vocoder's analysis spectrum, before resampling)
//
// Same algorithm as the JS formant-env.js; the design trade-offs are explained at the top of that file, this one only describes the method:
//   envelope E = harmonic-peak interpolation → mel axis (257 points) with pre-emphasis → all-pole fit (order 40) → smoothing along the mel axis
//   gain g(f) = E(f·a) / E(f), a = pitch ratio / formant ratio; at a = 1 the whole stage is bypassed
//   time smoothing happens before the fit (moving average of the normalised spectrum); sudden loudness jumps adopt the new spectrum immediately
#ifndef FORMANT_H
#define FORMANT_H
#include "fastmath.h"
#include "alloc.h"

#define FORMANT_ORDER 40          // all-pole order on the mel axis
#define MEL_POINTS 257            // number of mel-grid points (2^n + 1)
#define GRID_T (2 * (MEL_POINTS - 1))
#define SMOOTH_POINTS 10          // smoothing of the fitted envelope along the mel axis: half width in grid points (raised cosine, 0 at ±11)
#define MEL_K 1127.0
#define MEL_F 700.0
static inline double mel_of(double f) { return MEL_K * fm_log(1 + f / MEL_F); }
static inline double mel_inverse(double m) { return MEL_F * (fm_exp(m / MEL_K) - 1); }

typedef struct {
  double sampleRate, binHz;
  int L;                          // half window = bin count − 1
  // harmonic spacing estimate (bins)
  double spacingDefault, spacing;
  int dMin, dMax, kA, kB;
  float* centred;                 // magnitude spectrum with the mean removed
  float* corr;                    // autocorrelation per spacing
  // parameters
  double tau, lnMax, lnMin, lowHz, strength, a, val;
  int active;                     // a ≠ 1 and a valid envelope exists
  int haveEnv, dirty;
  double sinceUpdate;             // time since the last envelope update
  double smoothedEnergy;          // smoothed frame energy (for detecting "sudden loudness jumps")
  double held, maxHold;           // how long it has been frozen in a row / the limit
  // per bin
  float *g, *lnG;                 // linear gain (including energy normalisation) / ln gain
  float *P, *Pc, *slideOut, *slidePrefix, *slideSuffix;
  float* Ps;                      // time-averaged per-bin power (for energy normalisation)
  double* prefixSum;
  // each bin's position on the mel grid (integer index + fraction): itself / read point f·a. Stored split so computing the gain needs no per-bin float-to-int conversion
  int32_t *selfIndex, *warpedIndex;
  float *selfFraction, *warpedFraction;
  float* lowWeight;               // low-frequency guard weights
  // mel grid
  double Pw[MEL_POINTS], Pws[MEL_POINTS], preEmphasis[MEL_POINTS];
  float lnEnvelope[MEL_POINTS], lnPreEmphasisHalf[MEL_POINTS], cellPosition[MEL_POINTS];
  int cellLo[MEL_POINTS], cellHi[MEL_POINTS];
  int flatBelow;                  // flatten below this grid point for the fit (below 120 Hz is bass / kick)
  double melMax;
  double r[FORMANT_ORDER + 1], lpc[FORMANT_ORDER + 1], lpcNext[FORMANT_ORDER + 1];
  // smoothing of the fitted envelope: the weights, their sum, and the envelope extended at both ends by its end values
  double smoothWeights[2 * SMOOTH_POINTS + 1], smoothSum, lnExtended[MEL_POINTS + 2 * SMOOTH_POINTS];
  FftD gridFft;
  double gridIn[GRID_T], gridOut[GRID_T];
} Formant;

/** fractional mel-grid index → integer index (at most the second-to-last point) + fraction */
static inline void grid_split(double position, int32_t* index, float* fraction) {
  int i = (int)position;
  if (i >= MEL_POINTS - 1) i = MEL_POINTS - 2;
  *index = i;
  *fraction = (float)(position - i);
}

static void formant_build_warp(Formant* f) {
  const int n = f->L + 1;
  const double nyquist = f->sampleRate / 2, lo = f->lowHz, toGrid = (MEL_POINTS - 1) / f->melMax;
  for (int k = 0; k < n; k++) {
    const double freq = k * f->binHz, warped = fm_min(nyquist, freq * f->a);
    grid_split((float)(mel_of(warped) * toGrid), &f->warpedIndex[k], &f->warpedFraction[k]);
    // low-frequency guard: untouched when the lower of the source frequency and the output frequency (f·val) is below lowHz, reaching full effect within one octave
    const double lower = fm_min(freq, freq * f->val);
    f->lowWeight[k] = (float)(lower <= lo ? 0 : lower >= 2 * lo ? 1 : (lower - lo) / lo);
  }
}

static void formant_init(Formant* f, double sampleRate, int L) {
  const int n = L + 1, M = MEL_POINTS;
  f->sampleRate = sampleRate; f->L = L;
  f->binHz = sampleRate / (2.0 * L);
  f->spacingDefault = 320 / f->binHz;
  f->spacing = f->spacingDefault;
  f->dMin = imax(3, (int)fm_floor(70 / f->binHz));
  f->dMax = (int)__builtin_ceil(900 / f->binHz);
  f->kA = (int)__builtin_ceil(80 / f->binHz);
  f->kB = imin(L - f->dMax - 1, (int)fm_floor(4000 / f->binHz));
  f->centred = ALLOC(float, n + 4);
  f->corr = ALLOC(float, f->dMax + 2);
  f->tau = 0.045;
  f->lnMax = (20.0 / 20) * 2.302585092994046;      // +20 dB
  f->lnMin = -(30.0 / 20) * 2.302585092994046;     // −30 dB
  f->lowHz = 200;
  f->strength = 1; f->a = 1; f->val = 1;
  f->active = 0; f->haveEnv = 0; f->dirty = 1;
  f->sinceUpdate = 0; f->smoothedEnergy = 0; f->held = 0; f->maxHold = 0.08;

  f->g = ALLOC(float, n); f->lnG = ALLOC(float, n);
  for (int k = 0; k < n; k++) f->g[k] = 1;
  f->P = ALLOC(float, n); f->Pc = ALLOC(float, n); f->slideOut = ALLOC(float, n);
  f->slidePrefix = ALLOC(float, n); f->slideSuffix = ALLOC(float, n);
  f->Ps = ALLOC(float, n);
  f->prefixSum = ALLOC(double, n + 1);
  f->selfIndex = ALLOC(int32_t, n); f->warpedIndex = ALLOC(int32_t, n);
  f->selfFraction = ALLOC(float, n); f->warpedFraction = ALLOC(float, n); f->lowWeight = ALLOC(float, n);

  // mel grid: the bin range for each point (wide cells average, narrow cells interpolate linearly)
  const double nyquist = sampleRate / 2, melMax = mel_of(nyquist), dm = melMax / (M - 1);
  f->melMax = melMax;
  for (int i = 0; i < M; i++) {
    const double fc = mel_inverse(i * dm);
    const double fa = mel_inverse(fm_max(0, (i - 0.5) * dm)), fb = fm_min(nyquist, mel_inverse((i + 0.5) * dm));
    f->cellLo[i] = (int)__builtin_ceil(fa / f->binHz);
    f->cellHi[i] = imin(L, (int)fm_floor(fb / f->binHz));
    f->cellPosition[i] = (float)fm_min(L, fc / f->binHz);
    // +6 dB/oct (above 500 Hz): flattens the natural tilt of music / voice so the poles are not all spent on the lows
    f->preEmphasis[i] = 1 + (fc / 500) * (fc / 500);
    f->lnPreEmphasisHalf[i] = (float)(0.5 * fm_log(f->preEmphasis[i]));
  }
  f->flatBelow = imax(1, (int)fm_round((mel_of(120) / melMax) * (M - 1)));
  f->smoothSum = 0;
  for (int j = 0; j <= 2 * SMOOTH_POINTS; j++) {
    f->smoothWeights[j] = 1 + fm_cos(PI * (j - SMOOTH_POINTS) / (SMOOTH_POINTS + 1));
    f->smoothSum += f->smoothWeights[j];
  }
  fftd_init(&f->gridFft, GRID_T);
  for (int k = 0; k < n; k++) grid_split((float)((mel_of(k * f->binHz) / melMax) * (M - 1)), &f->selfIndex[k], &f->selfFraction[k]);
  formant_build_warp(f);
}

/** a = val/fr (read-point multiplier); val = pitch ratio (only used for the low-frequency guard) */
static void formant_set_warp(Formant* f, double a, double val) {
  if (!(a > 0)) a = 1;
  if (!(val > 0)) val = 1;
  if (fm_abs(a - 1) < 1e-9) a = 1;
  if (a == f->a && val == f->val) return;
  f->a = a; f->val = val;
  formant_build_warp(f);
  f->dirty = 1;
  if (a == 1) {
    f->active = 0;
    for (int k = 0; k <= f->L; k++) f->g[k] = 1;
  }
}

/**
 * Called by the vocoder for a frame that passes while the stage is bypassed (a = 1): the envelope is not followed during a bypass,
 * so what it holds describes the sound from before it. Drop it; the first frame after the bypass then starts the estimate from itself,
 * exactly as a new engine does, instead of shaping the new sound with the gain curve of an old one until the smoothing catches up.
 */
static void formant_forget(Formant* f) {
  f->haveEnv = 0;
  f->spacing = f->spacingDefault;
  f->smoothedEnergy = 0;
  f->sinceUpdate = 0; f->held = 0;
  f->dirty = 1;
}

static void formant_set_strength(Formant* f, double s) {
  s = fm_max(0, fm_min(1, s));
  if (s == f->strength) return;
  f->strength = s; f->dirty = 1;
}

/**
 * Sliding maximum: dst[k] = max(src[k−W .. k+W]), out-of-range parts ignored.
 * Block method (van Herk / Gil-Werman): split into blocks of the window width w = 2W+1, compute prefix and suffix maxima within each block;
 * any window spans at most two blocks, so the result is the larger of "the suffix max of the block holding the left end" and "the prefix max of the block holding the right end".
 */
static void slide_max(const float* src, float* dst, int n, int W, float* prefix, float* suffix) {
  const int w = 2 * W + 1;
  for (int start = 0; start < n; start += w) {
    const int end = start + w < n ? start + w : n;
    float m = -__builtin_inff();
    for (int i = start; i < end; i++) { if (src[i] > m) m = src[i]; prefix[i] = m; }
    m = -__builtin_inff();
    for (int i = end - 1; i >= start; i--) { if (src[i] > m) m = src[i]; suffix[i] = m; }
  }
  const int lastBlockStart = n - 1 - ((n - 1) % w);
  for (int k = 0; k < n; k++) {
    const int lo = k - W, hi = k + W;
    if (lo < 0) dst[k] = prefix[hi < n ? hi : n - 1];             // the window's left end is out of range: the whole window lies in the first block
    else if (hi >= n) dst[k] = lo >= lastBlockStart ? suffix[lo] : (suffix[lo] > prefix[n - 1] ? suffix[lo] : prefix[n - 1]);
    else dst[k] = suffix[lo] > prefix[hi] ? suffix[lo] : prefix[hi];
  }
}

/** Σ a[i]·b[i], four accumulators in parallel */
static inline float dot_f32(const float* a, const float* b, int n) {
  int i = 0;
  float sum = 0;
#ifdef __wasm_simd128__
  v128_t acc0 = wasm_f32x4_splat(0), acc1 = wasm_f32x4_splat(0);
  for (; i + 8 <= n; i += 8) {
    acc0 = wasm_f32x4_add(acc0, wasm_f32x4_mul(wasm_v128_load(a + i), wasm_v128_load(b + i)));
    acc1 = wasm_f32x4_add(acc1, wasm_f32x4_mul(wasm_v128_load(a + i + 4), wasm_v128_load(b + i + 4)));
  }
  acc0 = wasm_f32x4_add(acc0, acc1);
  sum = wasm_f32x4_extract_lane(acc0, 0) + wasm_f32x4_extract_lane(acc0, 1) + wasm_f32x4_extract_lane(acc0, 2) + wasm_f32x4_extract_lane(acc0, 3);
#endif
  for (; i < n; i++) sum += a[i] * b[i];
  return sum;
}

/** Harmonic spacing estimate: autocorrelation of the magnitude spectrum along frequency (80 Hz–4 kHz); the peak position = harmonic spacing (bins).
 * Takes "the smallest spacing that is strong enough" to avoid octave errors; with weak periodicity (noise / polyphony) it drifts back to the default. */
static void formant_spacing(Formant* f, const float* mag, double rate) {
  float *x = f->centred, *c = f->corr;
  const int kA = f->kA, kB = f->kB, dMin = f->dMin, dMax = f->dMax, kEnd = kB + dMax, span = kB - kA + 1;
  double mean = 0;
  for (int k = kA; k <= kEnd; k++) mean += mag[k];
  mean /= kEnd - kA + 1;
  for (int k = kA; k <= kEnd; k++) x[k] = (float)(mag[k] - mean);
  const float c0 = dot_f32(x + kA, x + kA, span);
  if (!(c0 > 0)) return;
  float cmax = 0;
  for (int d = dMin - 1; d <= dMax + 1; d++) {
    c[d] = dot_f32(x + kA, x + kA + d, span);
    if (d >= dMin && d <= dMax && c[d] > cmax) cmax = c[d];
  }
  double target = f->spacingDefault;
  if (cmax > 0.3f * c0) {
    for (int d = dMin; d <= dMax; d++) {
      if (c[d] >= 0.8f * cmax && c[d] >= c[d - 1] && c[d] >= c[d + 1]) {
        // parabolic interpolation for sub-bin precision
        const double den = (double)c[d - 1] - 2.0 * c[d] + c[d + 1];
        target = d + (den < 0 ? 0.5 * ((double)c[d - 1] - c[d + 1]) / den : 0);
        break;
      }
    }
  }
  f->spacing += (target - f->spacing) * rate;
}

/** Merge this frame into the smoothed spectrum and refit the envelope (written to lnEnvelope). Returns 0 if the signal is too weak. elapsed = time since the last update (seconds) */
static int formant_track(Formant* f, const float* mag, double elapsed) {
  const int n = f->L + 1, M = MEL_POINTS;
  float *P = f->P, *Pc = f->Pc, *peakMax = f->slideOut;
  double total = 0;
  for (int k = 0; k < n; k++) { const float p = mag[k] * mag[k]; P[k] = p; total += p; }
  if (!(total > 1e-12)) return 0;
  // Smoothing weight: normally from tau; if this frame is louder than before → the weight rises with the energy ratio (4× louder ≈ switch to the new spectrum);
  // if this frame is more than 10 dB quieter → the weight drops proportionally (decaying tails / noise floor do not rewrite the envelope).
  const double base = 1 - fm_exp(-elapsed / f->tau);
  double adopt = 1;
  if (f->haveEnv) {
    const double ratio = total / f->smoothedEnergy;
    if (ratio >= 1) { adopt = 1 - 1 / ratio; if (adopt < base) adopt = base; f->smoothedEnergy += (total - f->smoothedEnergy) * adopt; }
    else { adopt = base * (ratio < 0.1 ? ratio * 10 : 1); f->smoothedEnergy += (total - f->smoothedEnergy) * base; }
  } else f->smoothedEnergy = total;
  formant_spacing(f, mag, f->haveEnv ? 1 - fm_exp(-elapsed / 0.08) : 1);

  // 1) Harmonic-peak envelope: the loudest bin within half a harmonic spacing is a peak, and peaks are joined linearly in the dB domain.
  //    The envelope is only sampled at the harmonics; this connects the samples so the valleys between harmonics take no part in the fit.
  const int halfSpacing = imax(1, (int)fm_round(f->spacing * 0.5));
  slide_max(P, peakMax, n, halfSpacing, f->slidePrefix, f->slideSuffix);
  int k0 = -1;
  double l0 = 0;
  for (int k = 0; k < n; k++) {
    if (P[k] < peakMax[k] || !(P[k] > 0)) continue;
    const double l1 = fm_log(P[k]);
    if (k0 < 0) { for (int j = 0; j < k; j++) Pc[j] = P[k]; }
    else if (k - k0 > 1) {
      // a straight line in dB = a geometric sequence between neighbouring bins: one exp per segment
      const double ratio = fm_exp((l1 - l0) / (k - k0));
      double v = P[k0];
      for (int j = k0 + 1; j < k; j++) { v *= ratio; Pc[j] = (float)v; }
    }
    Pc[k] = P[k]; k0 = k; l0 = l1;
  }
  if (k0 < 0) return 0;
  for (int j = k0 + 1; j < n; j++) Pc[j] = P[k0];

  // 2) resample onto the mel grid + pre-emphasis
  double* cs = f->prefixSum;
  cs[0] = 0;
  for (int k = 0; k < n; k++) cs[k + 1] = cs[k] + Pc[k];
  double* Pw = f->Pw;
  for (int i = 0; i < M; i++) {
    const int lo = f->cellLo[i], hi = f->cellHi[i];
    double v;
    if (hi > lo) v = (cs[hi + 1] - cs[lo]) / (hi - lo + 1);
    else {
      const double x = f->cellPosition[i];
      const int kk = (int)x;
      v = kk >= f->L ? Pc[f->L] : Pc[kk] + ((double)Pc[kk + 1] - Pc[kk]) * (x - kk);
    }
    Pw[i] = v * f->preEmphasis[i];
  }
  for (int i = 0; i < f->flatBelow; i++) Pw[i] = Pw[f->flatBelow];

  // 3) time average (normalised by frame energy first, frames weighted equally; only the "shape" is averaged)
  double* Pws = f->Pws;
  float* Ps = f->Ps;
  const double inv = 1 / total;
  if (!f->haveEnv) {
    for (int i = 0; i < M; i++) Pws[i] = Pw[i] * inv;
    const float invf = (float)inv;
    for (int k = 0; k < n; k++) Ps[k] = P[k] * invf;
  } else {
    for (int i = 0; i < M; i++) Pws[i] += (Pw[i] * inv - Pws[i]) * adopt;
    const float invf = (float)inv, w = (float)adopt;
    for (int k = 0; k < n; k++) Ps[k] += (P[k] * invf - Ps[k]) * w;
  }

  // 4) autocorrelation = cosine transform of Pws (trapezoid weights). Extend Pws evenly into a T-point real sequence; the real part of its DFT is 2·r[lag]
  const int p = FORMANT_ORDER, T = GRID_T;
  double *r = f->r, *y = f->gridIn, *Y = f->gridOut;
  y[0] = Pws[0];
  y[M - 1] = Pws[M - 1];
  for (int i = 1; i < M - 1; i++) { y[i] = Pws[i]; y[T - i] = Pws[i]; }
  fftd_forward(&f->gridFft, y, Y);
  r[0] = 0.5 * Y[0];
  for (int lag = 1; lag <= p; lag++) r[lag] = 0.5 * Y[2 * lag];
  if (!(r[0] > 0)) return 0;
  r[0] *= 1 + 1e-4;                           // white-noise correction: limits the envelope's dynamic range and keeps the numbers stable

  // 5) Levinson-Durbin
  double *a = f->lpc, *next = f->lpcNext;
  for (int i = 0; i <= p; i++) a[i] = 0;
  a[0] = 1;
  double err = r[0];
  for (int i = 1; i <= p; i++) {
    double acc = r[i];
    for (int j = 1; j < i; j++) acc += a[j] * r[i - j];
    const double kk = -acc / err;
    for (int j = 1; j < i; j++) next[j] = a[j] + kk * a[i - j];
    for (int j = 1; j < i; j++) a[j] = next[j];
    a[i] = kk;
    err *= 1 - kk * kk;
    if (!(err > 1e-12 * r[0])) break;
  }

  // 6) envelope = sqrt(err)/|A(e^jθ)|, pre-emphasis removed.
  //    A at the mel-grid points = the DFT of the coefficient sequence zero-padded to T points (bins 0..M−1)
  const double lnErrHalf = 0.5 * fm_log(err > 0 ? err : 1e-300);
  for (int i = 0; i < T; i++) y[i] = 0;
  for (int q = 0; q <= p; q++) y[q] = a[q];
  fftd_forward(&f->gridFft, y, Y);
  for (int i = 0; i < M; i++) {
    const double re = i == 0 ? Y[0] : i == M - 1 ? Y[1] : Y[2 * i], im = i == 0 || i == M - 1 ? 0 : Y[2 * i + 1];
    f->lnEnvelope[i] = (float)(lnErrHalf - 0.5 * fm_log(re * re + im * im + 1e-300) - f->lnPreEmphasisHalf[i]);
  }

  // 7) smooth along the mel axis
  const int W = SMOOTH_POINTS;
  double* x = f->lnExtended;
  for (int i = 0; i < W; i++) { x[i] = f->lnEnvelope[0]; x[M + W + i] = f->lnEnvelope[M - 1]; }
  for (int i = 0; i < M; i++) x[i + W] = f->lnEnvelope[i];
  for (int i = 0; i < M; i++) {
    double v = 0;
    for (int j = 0; j <= 2 * W; j++) v += f->smoothWeights[j] * x[i + j];
    f->lnEnvelope[i] = (float)(v / f->smoothSum);
  }
  f->haveEnv = 1;
  return 1;
}

/** Compute each bin's gain from the envelope and normalise energy with the smoothed spectrum (both in sync, no extra time constant), written to g. limit = highest bin the vocoder actually outputs */
static void formant_gains(Formant* f, int limit) {
  const int n = f->L + 1, top = limit < n ? limit : n;
  const float *E = f->lnEnvelope, *lowWeight = f->lowWeight, *Ps = f->Ps;
  const int32_t *selfIndex = f->selfIndex, *warpedIndex = f->warpedIndex;
  const float *selfFraction = f->selfFraction, *warpedFraction = f->warpedFraction;
  float *lnG = f->lnG, *g = f->g;
  const float strength = (float)f->strength, lnMax = (float)f->lnMax, lnMin = (float)f->lnMin;
  lnG[0] = 0;
  for (int k = 1; k < n; k++) {
    const int iw = warpedIndex[k], is = selfIndex[k];
    const float atWarped = E[iw] + (E[iw + 1] - E[iw]) * warpedFraction[k];
    const float atSelf = E[is] + (E[is + 1] - E[is]) * selfFraction[k];
    float v = (atWarped - atSelf) * strength;
    v = v > lnMax ? lnMax : v < lnMin ? lnMin : v;
    lnG[k] = v * lowWeight[k];
  }
  for (int k = 1; k < n; k++) g[k] = fm_expf(lnG[k]);
  // energy normalisation: Σ|X·g|² = Σ|X|² (only over the bins that will be output)
  double num = 0, den = 0;
  for (int k = 1; k < top; k++) { const double pk = Ps[k]; num += pk; den += pk * g[k] * g[k]; }
  double sc = 0;
  if (num > 1e-20 && den > 1e-20) {
    sc = 0.5 * fm_log(num / den);
    if (sc > 1.386) sc = 1.386; else if (sc < -1.386) sc = -1.386;   // ±12 dB
  }
  const float scale = (float)fm_exp(sc);
  g[0] = scale;
  for (int k = 1; k < n; k++) g[k] *= scale;
}

/**
 * Called by the vocoder once per frame.
 * mag    channel 0's magnitude spectrum (L+1 points)
 * dt     input duration of this frame (seconds)
 * hold   non-zero = this frame the vocoder outputs "frozen old magnitudes" (a transient is coming): the envelope stays put too,
 *        otherwise the old sound would get the new sound's gain too early. Frozen for at most maxHold seconds.
 * limit  highest bin the vocoder actually outputs (energy normalisation only counts up to it)
 */
static void formant_update(Formant* f, const float* mag, double dt, int hold, int limit) {
  if (f->a == 1) { f->active = 0; return; }
  f->sinceUpdate += dt;
  // update the envelope at most every ~4 ms (at hop 64 the frame rate is 750/s; no need to compute every frame)
  const int due = f->sinceUpdate >= 0.004 || !f->haveEnv;
  int fresh = 0;
  if (due) {
    if (hold && f->haveEnv && f->held < f->maxHold) f->held += f->sinceUpdate;
    else if (formant_track(f, mag, f->sinceUpdate)) { fresh = 1; f->held = 0; }
    f->sinceUpdate = 0;
  }
  if (!f->haveEnv) { f->active = 0; return; }
  if (fresh || f->dirty) { formant_gains(f, limit); f->dirty = 0; }
  f->active = 1;
}

#endif
