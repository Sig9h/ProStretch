// formant-env.js — formants (envelope shifting on the vocoder's analysis spectrum, before resampling)
//
// Some design choices (compared with the common approach of "another STFT on the pitch-shifted output to correct it"):
//   1. The envelope is taken from the analysis spectrum of the **original signal** (the vocoder's channel-0 magnitude spectrum), not the shifted output.
//      Pitching up makes the harmonics sparse and pitching down leaves the highs empty; in both cases an envelope estimated on the output is inaccurate.
//   2. No second STFT: the gain is multiplied straight into the vocoder's output spectrum, with no extra latency and no second windowing.
//   3. Envelope estimate = harmonic-peak interpolation → all-pole fit on a mel axis.
//      The envelope is only sampled at the harmonics: estimate the harmonic spacing, take each harmonic peak, connect them in the dB domain, then fit the all-pole model,
//      so the fit does not "latch onto" single harmonics (the usual problem of plain LPC on high voices).
//      The mel axis concentrates the poles in the low-mid range where formants are, instead of spending them above 8 kHz.
//   4. Time smoothing happens before the fit (a moving average of the normalised spectrum, then one fit), not by averaging each frame's
//      fitted result: random fluctuations of single-frame fits would turn straight into gain jitter (it sounds "watery").
//      When a new sound is clearly louder than before (drum hits, phrase starts) the new spectrum is adopted at once, without a tail; otherwise that moment
//      would get the previous sound's gain curve: at best an odd timbre, at worst it hits the limiter and pushes down what follows.
//   5. The fitted envelope is smoothed along the mel axis. In a mix the fit also follows the strongest partials of the moment, whichever instrument they
//      belong to, and the gain is a ratio of two readings of that curve: its fine structure would become a comb of peaks and dips that keeps moving
//      and lies over every instrument, which is what a flanger does. Neighbouring formants lie further apart than the smoothing is wide, so they stay, with slightly flatter peaks.
//
// Gain derivation: the vocoder output's envelope is E(f); resampling by val then turns it into E(F/val).
// The target is E(F/fr) (fr = formant shift ratio), so the vocoder must multiply by
//     g(f) = E(f·a) / E(f), a = val / fr
// Keep formants = fr is 1; formant shift only = val is 1. At a = 1 the whole stage is bypassed, and a frame that passes bypassed
// drops the envelope (forget): switching back on starts from the sound of that moment.

import { FastFFT } from "./fft.js?v=1";

// The settings of the method. wasm/formant.h has the same numbers written out: change both together
const ORDER = 40;             // all-pole order on the mel axis
const MEL_POINTS = 257;       // number of mel-grid points (2^n + 1)
const SPACING_HZ = 320;       // harmonic spacing assumed when there is no clear harmonic structure (noise / polyphony)
const SMOOTH_POINTS = 10;     // smoothing of the fitted envelope along the mel axis: half width in grid points (raised cosine, 0 at ±11)
const TAU_MS = 45;            // envelope time smoothing (skipped automatically on sudden loudness jumps)
const BOOST_DB = 20, CUT_DB = 30;   // gain upper / lower limits (tighter on the boost side so the noise floor in the valleys is not raised)
const LOW_HZ = 200;           // start of the low-frequency guard: untouched below, full effect within one octave above

const MEL_K = 1127, MEL_F = 700;
const mel = (f) => MEL_K * Math.log(1 + f / MEL_F);
const imel = (m) => MEL_F * (Math.exp(m / MEL_K) - 1);

/**
 * Sliding maximum: dst[k] = max(src[k−W .. k+W]), out-of-range parts ignored.
 * Block method (van Herk / Gil-Werman): split into blocks of the window width w = 2W+1, compute prefix and suffix maxima within each block;
 * any window spans at most two blocks, so the result is the larger of "the suffix max of the block holding the left end" and "the prefix max of the block holding the right end".
 * All three passes are sequential scans, about 3 comparisons per element. prefix / suffix are scratch arrays of length ≥ n.
 */
function slideMax(src, dst, n, W, prefix, suffix) {
  const w = 2 * W + 1;
  for (let start = 0; start < n; start += w) {
    const end = start + w < n ? start + w : n;
    let m = -Infinity;
    for (let i = start; i < end; i++) { if (src[i] > m) m = src[i]; prefix[i] = m; }
    m = -Infinity;
    for (let i = end - 1; i >= start; i--) { if (src[i] > m) m = src[i]; suffix[i] = m; }
  }
  const lastBlockStart = n - 1 - ((n - 1) % w);
  for (let k = 0; k < n; k++) {
    const lo = k - W, hi = k + W;
    if (lo < 0) dst[k] = prefix[hi < n ? hi : n - 1];             // the window's left end is out of range: the whole window lies in the first block
    else if (hi >= n) dst[k] = lo >= lastBlockStart ? suffix[lo] : Math.max(suffix[lo], prefix[n - 1]);
    else dst[k] = suffix[lo] > prefix[hi] ? suffix[lo] : prefix[hi];
  }
}

export class EnvFormant {
  /** @param {object} o { sampleRate, L (half window = bin count − 1) } */
  constructor({ sampleRate = 48000, L = 2048 } = {}) {
    this.sr = sampleRate; this.L = L;
    this.binHz = sampleRate / (2 * L);
    this.order = ORDER;
    // harmonic spacing (bins): decides "one peak per how wide a range". Falls back to the default when there is no clear harmonic structure.
    this.dDef = SPACING_HZ / this.binHz;
    this.dSm = this.dDef;                       // smoothed spacing estimate
    this.dMin = Math.max(3, Math.floor(70 / this.binHz));
    this.dMax = Math.ceil(900 / this.binHz);
    this.kA = Math.ceil(80 / this.binHz);
    this.kB = Math.min(L - this.dMax - 1, Math.floor(4000 / this.binHz));
    this.xc = new Float32Array(L + 1);
    this.cc = new Float32Array(this.dMax + 2);
    this.tau = TAU_MS / 1000;
    this.lnMax = (BOOST_DB / 20) * Math.LN10;
    this.lnMin = -(CUT_DB / 20) * Math.LN10;
    this.lowHz = LOW_HZ;
    this.strength = 1;
    this.a = 1; this.val = 1;
    this.active = false;          // a ≠ 1 and a valid envelope exists
    this.haveEnv = false;
    this._dirty = true;           // a / strength changed, the gain must be recomputed
    this._acc = 0;                // time since the last envelope update
    this.totSm = 0;               // smoothed frame energy (for detecting "sudden loudness jumps")
    this._held = 0;               // how long it has been frozen in a row (seconds)
    this.maxHold = 0.08;          // freeze limit: beyond it an update is forced, so the envelope never stays on an old sound for long

    const n = L + 1, M = MEL_POINTS;
    this.M = M;
    this.g = new Float32Array(n).fill(1);       // linear gain (including energy normalisation), multiplied directly by the vocoder
    this.P = new Float32Array(n);               // power spectrum
    this.Pc = new Float32Array(n);              // power spectrum after harmonic-peak interpolation
    this.tmp = new Float32Array(n);
    this.runPrefix = new Float32Array(n);      // the two scratch arrays for slideMax
    this.runSuffix = new Float32Array(n);
    this.cs = new Float64Array(n + 1);          // prefix sums (for mel-cell averages)
    this.Pw = new Float64Array(M);              // mel-grid power (this frame)
    this.Pws = new Float64Array(M);             // mel-grid power (normalised time average) → fit input
    this.Ps = new Float32Array(n);              // per-bin power (same time average) → for energy normalisation
    this.lnEs = new Float32Array(M);            // ln envelope (magnitude), fitted from Pws and smoothed
    // smoothing of the fitted envelope: the weights, their sum, and the envelope extended at both ends by its end values
    this.smoothWeights = Float64Array.from({ length: 2 * SMOOTH_POINTS + 1 }, (_, j) => 1 + Math.cos((Math.PI * (j - SMOOTH_POINTS)) / (SMOOTH_POINTS + 1)));
    this.smoothSum = this.smoothWeights.reduce((sum, w) => sum + w, 0);
    this.lnEx = new Float64Array(M + 2 * SMOOTH_POINTS);
    this.r = new Float64Array(ORDER + 1);
    this.ac = new Float64Array(ORDER + 1);
    this.at = new Float64Array(ORDER + 1);

    // mel grid: the bin range for each point (wide cells average, narrow cells interpolate linearly)
    const nyq = sampleRate / 2, melMax = mel(nyq), dm = melMax / (M - 1);
    this.melMax = melMax;
    this.cLo = new Int32Array(M); this.cHi = new Int32Array(M);
    this.cPos = new Float32Array(M);
    this.pe = new Float64Array(M);              // pre-emphasis weights (power domain)
    this.lnPeHalf = new Float32Array(M);
    for (let i = 0; i < M; i++) {
      const fc = imel(i * dm);
      const fa = imel(Math.max(0, (i - 0.5) * dm)), fb = Math.min(nyq, imel((i + 0.5) * dm));
      const ka = Math.ceil(fa / this.binHz), kb = Math.floor(fb / this.binHz);
      this.cLo[i] = ka; this.cHi[i] = Math.min(L, kb);
      this.cPos[i] = Math.min(L, fc / this.binHz);
      // +6 dB/oct (above 500 Hz): flattens the natural tilt of music / voice so the poles are not all spent on the lows
      this.pe[i] = 1 + (fc / 500) * (fc / 500);
      this.lnPeHalf[i] = 0.5 * Math.log(this.pe[i]);
    }
    // flatten below 120 Hz for the fit: that is bass / kick and should not take poles (this range is not shifted anyway)
    this.iLo = Math.max(1, Math.round((mel(120) / melMax) * (M - 1)));
    // cos/sin table: θ_i = π·i/(M−1), period T = 2(M−1)
    // both cosine transforms on the mel grid (autocorrelation, and the all-pole model's response) use one 2(M−1)-point real FFT
    const T = this.T = 2 * (M - 1);
    this.gridFft = new FastFFT(T);
    this.gridIn = new Float64Array(T);
    this.gridOut = new Float64Array(T);
    // fractional index of each bin on the mel grid: mi = itself, mw = read point f·a (recomputed when a changes)
    this.mi = new Float32Array(n); this.mw = new Float32Array(n);
    this.wl = new Float32Array(n);              // low-frequency guard weights
    for (let k = 0; k < n; k++) this.mi[k] = (mel(k * this.binHz) / melMax) * (M - 1);
    this._buildWarp();
  }

  /** a = val/fr (read-point multiplier); val = pitch ratio (only used for the low-frequency guard) */
  setWarp(a, val = 1) {
    a = +a > 0 ? +a : 1; val = +val > 0 ? +val : 1;
    if (Math.abs(a - 1) < 1e-9) a = 1;
    if (a === this.a && val === this.val) return;
    this.a = a; this.val = val;
    this._buildWarp();
    this._dirty = true;
    if (a === 1) { this.active = false; this.g.fill(1); }
  }

  /**
   * Called by the vocoder for a frame that passes while the stage is bypassed (a = 1): the envelope is not followed during a bypass,
   * so what it holds describes the sound from before it. Drop it; the first frame after the bypass then starts the estimate from itself,
   * exactly as a new engine does, instead of shaping the new sound with the gain curve of an old one until the smoothing catches up.
   */
  forget() {
    this.haveEnv = false;
    this.dSm = this.dDef;
    this.totSm = 0;
    this._acc = 0; this._held = 0;
    this._dirty = true;
  }

  setStrength(s) {
    s = Math.max(0, Math.min(1, +s));
    if (s === this.strength) return;
    this.strength = s; this._dirty = true;
  }

  _buildWarp() {
    const n = this.L + 1, M = this.M, a = this.a, val = this.val;
    const nyq = this.sr / 2, lo = this.lowHz;
    for (let k = 0; k < n; k++) {
      const f = k * this.binHz;
      const fw = Math.min(nyq, f * a);
      this.mw[k] = (mel(fw) / this.melMax) * (M - 1);
      // low-frequency guard: untouched when the lower of the source frequency and the output frequency (f·val) is below lowHz
      const fl = Math.min(f, f * val);
      this.wl[k] = fl <= lo ? 0 : fl >= 2 * lo ? 1 : (fl - lo) / lo;
    }
  }

  /** Harmonic spacing estimate: autocorrelation of the magnitude spectrum along frequency (80 Hz–4 kHz); the peak position = harmonic spacing (bins).
   * Takes "the smallest spacing that is strong enough" to avoid octave errors; with weak periodicity (noise / polyphony) it drifts back to the default. */
  _spacing(mag, al) {
    const x = this.xc, c = this.cc, kA = this.kA, kB = this.kB, dMin = this.dMin, dMax = this.dMax;
    let mu = 0;
    const kEnd = kB + dMax;
    for (let k = kA; k <= kEnd; k++) mu += mag[k];
    mu /= kEnd - kA + 1;
    let c0 = 0;
    for (let k = kA; k <= kEnd; k++) { const v = mag[k] - mu; x[k] = v; if (k <= kB) c0 += v * v; }
    if (!(c0 > 0)) return;
    let cmax = 0;
    for (let d = dMin - 1; d <= dMax + 1; d++) {
      let s2 = 0;
      for (let k = kA; k <= kB; k++) s2 += x[k] * x[k + d];
      c[d] = s2;
      if (d >= dMin && d <= dMax && s2 > cmax) cmax = s2;
    }
    let target = this.dDef;
    if (cmax > 0.3 * c0) {
      for (let d = dMin; d <= dMax; d++) {
        if (c[d] >= 0.8 * cmax && c[d] >= c[d - 1] && c[d] >= c[d + 1]) {
          // parabolic interpolation for sub-bin precision
          const den = c[d - 1] - 2 * c[d] + c[d + 1];
          target = d + (den < 0 ? 0.5 * (c[d - 1] - c[d + 1]) / den : 0);
          break;
        }
      }
    }
    this.dSm += (target - this.dSm) * al;
  }

  /**
   * Merge this frame into the smoothed spectrum and refit the envelope (written to this.lnEs). Returns false if the signal is too weak.
   * @param dtAcc time since the last update (seconds)
   */
  _track(mag, dtAcc) {
    const n = this.L + 1, M = this.M, P = this.P, Pc = this.Pc, tmp = this.tmp;
    let tot = 0;
    for (let k = 0; k < n; k++) { const m = mag[k]; const p = m * m; P[k] = p; tot += p; }
    if (!(tot > 1e-12)) return false;
    // Smoothing weight: normally from tau; if this frame is louder than before → the weight rises with the energy ratio (4× louder ≈ switch to the new spectrum);
    // if this frame is more than 10 dB quieter → the weight drops proportionally (decaying tails / noise floor do not rewrite the envelope).
    const al = 1 - Math.exp(-dtAcc / this.tau);
    let ae = 1;
    if (this.haveEnv) {
      const ratio = tot / this.totSm;
      if (ratio >= 1) { ae = 1 - 1 / ratio; if (ae < al) ae = al; this.totSm += (tot - this.totSm) * ae; }
      else { ae = al * (ratio < 0.1 ? ratio * 10 : 1); this.totSm += (tot - this.totSm) * al; }
    } else this.totSm = tot;
    this._spacing(mag, this.haveEnv ? 1 - Math.exp(-dtAcc / 0.08) : 1);
    // 1) Harmonic-peak envelope: the loudest bin within half a harmonic spacing is a peak, and peaks are joined linearly in the dB domain.
    //    The envelope is only sampled at the harmonics; this connects the samples so the valleys between harmonics take no part in the fit.
    const Wp = Math.max(1, Math.round(this.dSm * 0.5));
    slideMax(P, tmp, n, Wp, this.runPrefix, this.runSuffix);
    let k0 = -1, l0 = 0;
    for (let k = 0; k < n; k++) {
      if (P[k] < tmp[k] || !(P[k] > 0)) continue;
      const l1 = Math.log(P[k]);
      if (k0 < 0) { for (let j = 0; j < k; j++) Pc[j] = P[k]; }
      else {
        // a straight line in dB = a geometric sequence between neighbouring bins: one exp per segment
        const ratio = Math.exp((l1 - l0) / (k - k0));
        let v = P[k0];
        for (let j = k0 + 1; j < k; j++) { v *= ratio; Pc[j] = v; }
      }
      Pc[k] = P[k]; k0 = k; l0 = l1;
    }
    if (k0 < 0) return false;
    for (let j = k0 + 1; j < n; j++) Pc[j] = P[k0];
    // 2) resample onto the mel grid + pre-emphasis
    const cs = this.cs;
    cs[0] = 0;
    for (let k = 0; k < n; k++) cs[k + 1] = cs[k] + Pc[k];
    const Pw = this.Pw, pe = this.pe;
    for (let i = 0; i < M; i++) {
      const lo = this.cLo[i], hi = this.cHi[i];
      let v;
      if (hi > lo) v = (cs[hi + 1] - cs[lo]) / (hi - lo + 1);
      else {
        const x = this.cPos[i], kk = x | 0, t = x - kk;
        v = kk >= this.L ? Pc[this.L] : Pc[kk] + (Pc[kk + 1] - Pc[kk]) * t;
      }
      Pw[i] = v * pe[i];
    }
    for (let i = 0; i < this.iLo; i++) Pw[i] = Pw[this.iLo];
    // 3) time average (normalised by frame energy first, frames weighted equally; only the "shape" is averaged)
    const Pws = this.Pws, Ps = this.Ps, inv = 1 / tot;
    if (!this.haveEnv) {
      for (let i = 0; i < M; i++) Pws[i] = Pw[i] * inv;
      for (let k = 0; k < n; k++) Ps[k] = P[k] * inv;
    } else {
      for (let i = 0; i < M; i++) Pws[i] += (Pw[i] * inv - Pws[i]) * ae;
      for (let k = 0; k < n; k++) Ps[k] += (P[k] * inv - Ps[k]) * ae;
    }
    // 4) autocorrelation = cosine transform of Pws (trapezoid weights). Extend Pws evenly into a T-point real sequence; the real part of its DFT is 2·r[lag]
    const p = this.order, r = this.r, T = this.T, y = this.gridIn, Y = this.gridOut;
    y[0] = Pws[0];
    y[M - 1] = Pws[M - 1];
    for (let i = 1; i < M - 1; i++) { y[i] = Pws[i]; y[T - i] = Pws[i]; }
    this.gridFft.packedForward(y, Y);
    r[0] = 0.5 * Y[0];
    for (let lag = 1; lag <= p; lag++) r[lag] = 0.5 * Y[2 * lag];
    if (!(r[0] > 0)) return false;
    r[0] *= 1 + 1e-4;                           // white-noise correction: limits the envelope's dynamic range and keeps the numbers stable
    // 5) Levinson-Durbin
    const a = this.ac, at = this.at;
    a.fill(0); a[0] = 1;
    let err = r[0];
    for (let i = 1; i <= p; i++) {
      let acc = r[i];
      for (let j2 = 1; j2 < i; j2++) acc += a[j2] * r[i - j2];
      const kk = -acc / err;
      for (let j2 = 1; j2 < i; j2++) at[j2] = a[j2] + kk * a[i - j2];
      for (let j2 = 1; j2 < i; j2++) a[j2] = at[j2];
      a[i] = kk;
      err *= 1 - kk * kk;
      if (!(err > 1e-12 * r[0])) break;
    }
    // 6) envelope = sqrt(err)/|A(e^jθ)|, pre-emphasis removed
    //    A at the mel-grid points = the DFT of the coefficient sequence zero-padded to T points (bins 0..M−1)
    const lnE = this.lnEs, lnErrHalf = 0.5 * Math.log(err > 0 ? err : 1e-300);
    y.fill(0);
    for (let q = 0; q <= p; q++) y[q] = a[q];
    this.gridFft.packedForward(y, Y);
    for (let i = 0; i < M; i++) {
      const re = i === 0 ? Y[0] : i === M - 1 ? Y[1] : Y[2 * i], im = i === 0 || i === M - 1 ? 0 : Y[2 * i + 1];
      lnE[i] = lnErrHalf - 0.5 * Math.log(re * re + im * im + 1e-300) - this.lnPeHalf[i];
    }
    // 7) smooth along the mel axis
    const W = SMOOTH_POINTS, weights = this.smoothWeights, sum = this.smoothSum, x = this.lnEx;
    x.fill(lnE[0], 0, W); x.set(lnE, W); x.fill(lnE[M - 1], M + W);
    for (let i = 0; i < M; i++) {
      let v = 0;
      for (let j = 0; j <= 2 * W; j++) v += weights[j] * x[i + j];
      lnE[i] = v / sum;
    }
    this.haveEnv = true;
    return true;
  }

  /** Compute each bin's gain from the envelope and normalise energy with the smoothed spectrum (both in sync, no extra time constant); written to this.g */
  _gains(lim) {
    const n = this.L + 1, E = this.lnEs, M1 = this.M - 1, s = this.strength;
    const mi = this.mi, mw = this.mw, wl = this.wl, Ps = this.Ps, g = this.g;
    const lnMax = this.lnMax, lnMin = this.lnMin;
    let num = 0, den = 0;
    const top = lim < n ? lim : n;
    for (let k = 1; k < n; k++) {
      const w = wl[k];
      let v = 0;
      if (w > 0) {
        let x = mw[k], i0 = x | 0; if (i0 >= M1) i0 = M1 - 1;
        const ew = E[i0] + (E[i0 + 1] - E[i0]) * (x - i0);
        x = mi[k]; i0 = x | 0; if (i0 >= M1) i0 = M1 - 1;
        const e0 = E[i0] + (E[i0 + 1] - E[i0]) * (x - i0);
        v = (ew - e0) * s;
        if (v > lnMax) v = lnMax; else if (v < lnMin) v = lnMin;
        v *= w;
      }
      const e = v === 0 ? 1 : Math.exp(v);
      g[k] = e;
      if (k < top) { const pk = Ps[k]; num += pk; den += pk * e * e; }
    }
    // energy normalisation: Σ|X·g|² = Σ|X|² (only over the bins that will be output)
    let sc = 0;
    if (num > 1e-20 && den > 1e-20) {
      sc = 0.5 * Math.log(num / den);
      if (sc > 1.386) sc = 1.386; else if (sc < -1.386) sc = -1.386;   // ±12 dB
    }
    const scale = Math.exp(sc);
    g[0] = scale;
    for (let k = 1; k < n; k++) g[k] *= scale;
  }

  /**
   * Called by the vocoder once per frame.
   * @param mag   magnitude spectrum of the mid channel (L+1 points)
   * @param dt    input duration of this frame (seconds) = Ha / sr
   * @param hold  true = this frame the vocoder outputs "frozen old magnitudes" (a transient is coming): the envelope stays put too,
   *              otherwise the old sound would get the new sound's gain too early. Frozen for at most maxHold seconds.
   * @param lim   highest bin the vocoder actually outputs (energy normalisation only counts up to it)
   */
  update(mag, dt, hold, lim) {
    if (this.a === 1) { this.active = false; return; }
    this._acc += dt;
    // update the envelope at most every ~4 ms (at Ha=64 the frame rate is 750/s; no need to compute every frame)
    const due = this._acc >= 0.004 || !this.haveEnv;
    let fresh = false;
    if (due) {
      if (hold && this.haveEnv && this._held < this.maxHold) this._held += this._acc;
      else if (this._track(mag, this._acc)) { fresh = true; this._held = 0; }
      this._acc = 0;
    }
    if (!this.haveEnv) { this.active = false; return; }
    if (fresh || this._dirty) { this._gains(lim); this._dirty = false; }
    this.active = true;
  }
}
