// formant-truth.mjs — an objective evaluation of formant processing (with ground truth)
// Synthesises "source-filter" vowels: harmonic amplitude = S(h)·V(h·F0). For "pitch shift val + formant shift fr",
// the ideal output = harmonics at h·F0·val with amplitude S(h)·V(h·F0·val/fr) (the vocal tract stays put and only the pitch changes / only the tract moves).
// Metrics: dB error of each output harmonic's amplitude against the ideal (RMS with the overall level removed), and the share of energy between harmonics.
// One table per envelope shape (all-pole / Gaussian peaks), each row averaged over 4 vowels × 3 fundamentals (110/220/440 Hz).
// usage: node tools/formant-truth.mjs [impl...]   impl: off (no processing) | on (formant processing)
//       DETAIL=1 prints every case; ONLY="+5 keep" runs only the operations whose names match
import { renderOffline } from "../engine/index.js";
import { FastFFT } from "../engine/fft.js";

const impls = process.argv.slice(2).length ? process.argv.slice(2) : ["off", "on"];
const ONLY = process.env.ONLY ? process.env.ONLY.split(",") : null;
const SR = 48000;

// test vowels, [formant Hz, bandwidth Hz]: F1–F3 of i, u and e are within 4% of the male averages in Peterson & Barney (1952) for /i/, /u/ and /ɛ/ (e exactly);
// a is an open vowel with F1 near their /ɑ/ but F2 and F3 7–12% higher; F4 and the bandwidths are not from that paper (it gives neither)
const VOWELS = {
  a: [[700, 110], [1220, 120], [2600, 160], [3500, 200]],
  i: [[280, 80], [2250, 140], [2890, 180], [3600, 220]],
  u: [[310, 80], [870, 110], [2250, 150], [3300, 200]],
  e: [[530, 90], [1840, 130], [2480, 170], [3500, 210]],
};
// magnitude response of cascaded second-order resonators (Klatt style)
function tract(f, fm) {
  let v = 1;
  for (const [F, B] of fm) {
    const a = 1 - (f / F) ** 2, b = (f * B) / (F * F);
    v *= 1 / Math.sqrt(a * a + b * b);
  }
  return v;
}
// Gaussian-peak envelope (not all-pole shaped, so the evaluation does not favour LPC)
function gauss(f, fm) {
  let v = 0.02;
  const g = [1, 0.6, 0.32, 0.2];
  fm.forEach(([F, B], i) => { v += g[i] * Math.exp(-((f - F) ** 2) / (2 * (B * 1.4) ** 2)); });
  return v;
}
// harmonic h starts at phase 1.7·h radians, so the harmonics do not all peak at the same instant
function synth(f0, envFn, dur = 2.0) {
  const N = Math.round(SR * dur), x = new Float32Array(N);
  let pk = 0;
  for (let h = 1; h * f0 < 16000; h++) {
    const f = h * f0, a = envFn(f) / h, ph = h * 1.7;
    for (let i = 0; i < N; i++) x[i] += a * Math.sin((2 * Math.PI * f * i) / SR + ph);
  }
  for (let i = 0; i < N; i++) pk = Math.max(pk, Math.abs(x[i]));
  const s = 0.4 / pk;
  for (let i = 0; i < N; i++) x[i] *= s;
  return x;
}
const NF = 32768, fft = new FastFFT(NF), spec = new Float64Array(NF);
/** magnitude spectrum (bins 0 … NF/2 − 1) of the middle NF samples, Hann-windowed */
function spectrum(y) {
  const s = Math.max(0, Math.floor((y.length - NF) / 2));
  for (let i = 0; i < NF; i++) spec[i] = (y[s + i] || 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / NF));
  fft.packedForward(spec, spec);                            // [X0, X_{NF/2}, re1, im1, re2, im2, …]
  const m = new Float64Array(NF / 2);
  m[0] = Math.abs(spec[0]);
  for (let k = 1; k < NF / 2; k++) m[k] = Math.hypot(spec[2 * k], spec[2 * k + 1]);
  return m;
}
function peakNear(mag, f) {
  const k0 = (f * NF) / SR, w = Math.max(2, k0 * 0.012);
  let p = 0;
  for (let k = Math.max(1, Math.floor(k0 - w)); k <= Math.min(mag.length - 1, Math.ceil(k0 + w)); k++) if (mag[k] > p) p = mag[k];
  return p;
}
/** harmonic envelope error (dB RMS, mean removed) + the noise floor between harmonics (relative to total harmonic energy, dB) */
function score(y, f0out, idealAt) {
  const mag = spectrum(y);
  const hs = [];
  let imax = 0;
  for (let h = 1; h * f0out < 8000; h++) { const a = idealAt(h); if (a > imax) imax = a; }
  for (let h = 1; h * f0out < 8000; h++) {
    const f = h * f0out;
    if (f < 180) continue;
    const want = idealAt(h);
    if (want < imax * 0.01) continue;                       // only harmonics within −40 dB of the ideal
    const got = peakNear(mag, f);
    hs.push(20 * Math.log10((got + 1e-12) / want));
  }
  const mean = hs.reduce((a, b) => a + b, 0) / hs.length;
  const rms = Math.sqrt(hs.reduce((a, b) => a + (b - mean) ** 2, 0) / hs.length);
  const worst = hs.reduce((a, b) => Math.max(a, Math.abs(b - mean)), 0);
  // energy between harmonics: what lies further from every harmonic than 12 Hz or 1.2% of the frequency (whichever is larger), against what lies within
  let eh = 0, en = 0;
  const kHi = Math.floor((8000 * NF) / SR);
  for (let k = Math.floor((150 * NF) / SR); k < kHi; k++) {
    const f = (k * SR) / NF, r = f / f0out, d = Math.abs(r - Math.round(r)) * f0out;
    if (d < Math.max(12, f * 0.012)) eh += mag[k] * mag[k]; else en += mag[k] * mag[k];
  }
  return { rms, worst, noise: 10 * Math.log10((en + 1e-30) / (eh + 1e-30)) };
}

const OPS = [
  ["pitch +5 keep", 5, 0], ["pitch +12 keep", 12, 0], ["pitch -5 keep", -5, 0], ["pitch -12 keep", -12, 0],
  ["formant +5", 0, 5], ["formant -5", 0, -5], ["formant +12", 0, 12], ["pitch +7 formant -3", 7, -3],
];
const F0S = [110, 220, 440];
function render(x, pitch, fst, impl) {
  return renderOffline([x], {
    sampleRate: SR, tempo: 1, pitchSemitones: pitch, formantSemitones: fst,
    formantEnabled: impl !== "off",
  })[0];
}

const detail = process.env.DETAIL === "1";
for (const [shape, envMaker] of [["all-pole vowels", (fm) => (f) => tract(f, fm)], ["Gaussian-peak vowels", (fm) => (f) => gauss(f, fm)]]) {
  console.log(`\n===== ${shape}: harmonic envelope error, dB RMS (lower is better; in brackets = worst harmonic / noise between harmonics, dB) =====`);
  console.log("operation".padEnd(22) + impls.map((s) => s.padStart(22)).join(""));
  const tot = impls.map(() => 0); let cnt = 0;
  for (const [name, pitch, fst] of OPS) {
    if (ONLY && !ONLY.some((o) => name.includes(o))) continue;
    const acc = impls.map(() => ({ rms: 0, worst: 0, noise: 0 }));
    let n = 0;
    for (const vn of Object.keys(VOWELS)) for (const f0 of F0S) {
      const fm = VOWELS[vn], env = envMaker(fm);
      const x = synth(f0, env);
      const val = Math.pow(2, pitch / 12), fr = Math.pow(2, fst / 12);
      const ideal = (h) => env((h * f0 * val) / fr) / h;
      impls.forEach((impl, ii) => {
        const y = render(x, pitch, fst, impl);
        const s = score(y, f0 * val, ideal);
        acc[ii].rms += s.rms; acc[ii].worst = Math.max(acc[ii].worst, s.worst); acc[ii].noise += s.noise;
        if (detail) console.log(`   ${name} ${vn} f0=${f0} ${impl}: rms=${s.rms.toFixed(2)} worst=${s.worst.toFixed(1)} noise=${s.noise.toFixed(1)}`);
      });
      n++;
    }
    console.log(name.padEnd(22) + acc.map((a) => `${(a.rms / n).toFixed(2)} (${a.worst.toFixed(1)} / ${(a.noise / n).toFixed(0)})`.padStart(22)).join(""));
    acc.forEach((a, i) => { tot[i] += a.rms / n; }); cnt++;
  }
  console.log("average".padEnd(22) + tot.map((t) => (t / cnt).toFixed(2).padStart(22)).join(""));
}
