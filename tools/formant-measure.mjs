// formant-measure.mjs — functions for measuring formant shift (a library: formant-shift-check.mjs is the script that runs them)
// Method: compute the "long-term average spectral envelope" of the input and of the output (cepstral smoothing, on a logarithmic frequency grid),
// then grid-search the r for which env_y(f) ≈ env_x(f/r): that r is the measured formant shift factor.
import { FastFFT } from "../engine/fft.js";

const SR = 48000;

export function vowel(f0 = 150, formants = [[700, 170, 1.0], [1200, 190, 0.6], [2600, 300, 0.32]], dur = 2.5, amp = 0.12) {
  const N = Math.round(SR * dur);
  const x = new Float32Array(N);
  const env = (f) => formants.reduce((a, [fc, bw, g]) => a + g * Math.exp(-((f - fc) ** 2) / (2 * bw * bw)), 0.01);
  for (let h = 1; h * f0 < SR / 2; h++) {
    const f = h * f0, a = env(f) / Math.sqrt(h);
    if (a < 1e-4) continue;
    for (let i = 0; i < N; i++) x[i] += amp * a * Math.sin((2 * Math.PI * f * i) / SR);
  }
  return x;
}

/** long-term average magnitude spectrum (averaged over 4 frames) */
function avgMag(y, N = 4096) {
  const M = N / 2, mag = new Float64Array(M + 1), fft = new FastFFT(N), buf = new Float64Array(N);
  const starts = [0.25, 0.4, 0.55, 0.7].map((t) => Math.floor(y.length * t));
  let cnt = 0;
  for (const s of starts) {
    if (s + N > y.length) continue;
    for (let i = 0; i < N; i++) buf[i] = y[s + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
    fft.packedForward(buf, buf);                            // [X0, X_M, re1, im1, re2, im2, …]
    mag[0] += Math.abs(buf[0]); mag[M] += Math.abs(buf[1]);
    for (let k = 1; k < M; k++) mag[k] += Math.hypot(buf[2 * k], buf[2 * k + 1]);
    cnt++;
  }
  for (let k = 0; k <= M; k++) mag[k] /= Math.max(1, cnt);
  return mag;
}

/** cepstrally smoothed log envelope (qCut in cepstral samples) */
export function envOf(y, N = 4096, qCut = 90) {
  const mag = avgMag(y, N);
  const M = N / 2, fft = new FastFFT(N), buf = new Float64Array(N);
  // the real part of bin k of a packed spectrum
  const real = (k) => (k === 0 ? buf[0] : k === M ? buf[1] : buf[2 * k]);
  // the log spectrum mirrored into an even sequence: its transform (the cepstrum) is real and even too, so one forward transform serves both ways
  for (let k = 0; k <= M; k++) {
    const v = Math.log(mag[k] + 1e-9);
    buf[k] = v;
    if (k > 0 && k < M) buf[N - k] = v;
  }
  fft.packedForward(buf, buf);
  const cep = new Float64Array(N);
  for (let q = 0; q <= Math.min(qCut, M); q++) {            // keep only the low quefrencies
    cep[q] = real(q) / N;
    if (q > 0 && q < M) cep[N - q] = cep[q];
  }
  buf.set(cep);
  fft.packedForward(buf, buf);
  const env = new Float64Array(M + 1);
  for (let k = 0; k <= M; k++) env[k] = real(k);
  return env;
}

const F_LO = 120, F_HI = 5200, NPTS = 96;

/** sample the envelope on a logarithmic frequency grid */
function grid(env, N = 4096) {
  const M = env.length - 1;
  const out = new Float64Array(NPTS);
  for (let i = 0; i < NPTS; i++) {
    const f = F_LO * Math.pow(F_HI / F_LO, i / (NPTS - 1));
    const x = (f * N) / SR;
    const k = Math.min(M - 1, Math.max(0, x | 0));
    const t = x - k;
    out[i] = env[k] + (env[k + 1] - env[k]) * t;
  }
  return out;
}

/** the shift factors searched, in steps of 1/200: wide enough for ±12 semitones (×0.5 … ×2) with room to spare */
const R_LO = 0.45, R_HI = 2.3, R_PER_UNIT = 200;

/** grid-search the best shift factor r: env_y(f) ≈ env_x(f/r). NaN when the best match is at an end of the range searched: the real shift is then outside it */
export function measureShift(x, y) {
  const ex = grid(envOf(x)), ey = grid(envOf(y));
  const first = Math.round(R_LO * R_PER_UNIT), last = Math.round(R_HI * R_PER_UNIT);
  let best = NaN, bestErr = Infinity;
  for (let s = first; s <= last; s++) {
    const r = s / R_PER_UNIT;
    const step = Math.log(r) / Math.log(F_HI / F_LO) * (NPTS - 1);
    let err = 0, n = 0;
    for (let i = 0; i < NPTS; i++) {
      const j = i - step;
      if (j < 2 || j > NPTS - 3) continue;
      const j0 = Math.floor(j), t = j - j0;
      const v = ex[j0] + (ex[j0 + 1] - ex[j0]) * t;
      const d = ey[i] - v;
      err += d * d; n++;
    }
    if (n > 20) { err /= n; if (err < bestErr) { bestErr = err; best = r; } }
  }
  return best === first / R_PER_UNIT || best === last / R_PER_UNIT ? NaN : best;
}
