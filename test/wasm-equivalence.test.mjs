// wasm-equivalence.test.mjs — consistency between the Pro engine's two implementations (JS / wasm)
//
// A. Whole-buffer offline rendering: spectra and levels statistically equal.
//    Waveforms cannot be compared here: the two sides implement maths functions differently (wasm uses its own polynomial approximations), and in a phase vocoder a single
//    flip of a "transient / steady" decision (triggered by the tiniest numerical difference) sends the partials' phases down another equally valid path,
//    after which waveforms differ while spectra stay the same. So what is compared is 1/3-octave band energy, 5 ms short-term level and overall level, with thresholds leaving a margin over measured values.
//    These catch "timbre, loudness or transients changed", not phase-level differences.
//    Neither side may produce NaN / Inf. (Offline rendering pads / trims both to the same length; whether the two produce the same number of samples is checked in B.)
//    A3 does the same at the slowest tempos the player offers (stretch ratios of 20–80, analysis hops of 2–8 samples), on short excerpts.
//    A4 compares the 200 ms after the formant is switched off and on again in the middle of a stream, with a different sound by then.
// B. Streaming + parameter changes while running: random (fixed seed) push block sizes, read sizes and parameter operations.
//    The accounting at every step (hop, queue length, consumed, readable samples) must be exactly the same, with similar overall levels.
//
// run it after changing the Pro engine in engine/ (JS) or engine/wasm/ (C): npm run test:equivalence
import fs from "node:fs";
import { ProEngine, ProEngineWasm } from "../engine/index.js";
import { renderOffline } from "../engine/pro-engine-base.js";      // the entry point renders with one implementation at a time; here both are needed side by side

// optional, not in the repository: any 6 s of music, 48 kHz stereo, interleaved float32 little-endian
// (ffmpeg -i in.wav -t 6 -ar 48000 -ac 2 -f f32le test/fixtures/song6s48.f32); without it the song-clip case is skipped
const CLIP = new URL("./fixtures/song6s48.f32", import.meta.url);
const wasmModule = new WebAssembly.Module(fs.readFileSync(new URL("../engine/pro-engine.wasm", import.meta.url)));
const makeJs = (o) => new ProEngine(o), makeWasm = (o) => new ProEngineWasm(wasmModule, o);

// ---------------------------------------------------------------- material (generated deterministically)
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

function synthMix(sr, seconds, seed) {
  const n = Math.round(sr * seconds), L = new Float32Array(n), R = new Float32Array(n), rnd = rng(seed);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let v = 0;
    for (let h = 1; h <= 12; h++) v += (0.18 / h) * Math.sin(2 * Math.PI * 196 * h * t + h) / (1 + ((h * 196 - 900) / 400) ** 2);
    const w = 0.12 * Math.sin(2 * Math.PI * (330 + 40 * Math.sin(2 * Math.PI * 5 * t)) * t);
    L[i] = v + w; R[i] = 0.8 * v - w;
  }
  const hit = (t0, amp, decay) => { const s = Math.round(t0 * sr); for (let i = 0; i < sr * 0.2 && s + i < n; i++) { const x = amp * Math.exp(-i / (decay * sr)) * (rnd() * 2 - 1); L[s + i] += x; R[s + i] += 0.6 * x; } };
  hit(0, 0.7, 0.01); hit(0.4, 0.6, 0.02); hit(0.41, 0.5, 0.005); hit(0.9, 0.8, 0.03);
  for (let i = Math.round(1.2 * sr); i < Math.min(n, Math.round(1.35 * sr)); i++) { L[i] = 0; R[i] = 0; }   // silent gaps
  hit(1.36, 0.9, 0.015);
  return [L, R];
}
function noise(sr, seconds, seed) { const n = Math.round(sr * seconds), rnd = rng(seed), L = new Float32Array(n), R = new Float32Array(n); for (let i = 0; i < n; i++) { L[i] = 0.3 * (rnd() * 2 - 1); R[i] = 0.3 * (rnd() * 2 - 1); } return [L, R]; }
function songClip(seconds) {
  if (!fs.existsSync(CLIP)) return null;
  const raw = fs.readFileSync(CLIP), n = Math.min(raw.length / 8, Math.round(48000 * seconds));
  const L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = raw.readFloatLE(i * 8); R[i] = raw.readFloatLE(i * 8 + 4); }
  return [L, R];
}


let passed = 0, failed = 0;
function check(name, problem) {
  if (problem) { failed++; console.log(`  [FAIL] ${name}: ${problem}`); } else passed++;
}

// ---------------------------------------------------------------- A. offline rendering: spectra and levels
function fftInPlace(re, im) {
  const N = re.length;
  for (let i = 1, j = 0; i < N; i++) { let bit = N >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let len = 2; len <= N; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
    for (let i = 0; i < N; i += len) { let cr = 1, ci = 0; for (let k = 0; k < half; k++) {
      const vr = re[i + k + half] * cr - im[i + k + half] * ci, vi = re[i + k + half] * ci + im[i + k + half] * cr;
      re[i + k + half] = re[i + k] - vr; im[i + k + half] = im[i + k] - vi; re[i + k] += vr; im[i + k] += vi;
      const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } }
  }
}
const BAND_EDGES = []; for (let f = 50; f < 22000; f *= Math.pow(2, 1 / 3)) BAND_EDGES.push(f); BAND_EDGES.push(22000);
/** energy per 1/3-octave band per frame (2048 points, hop 1024) */
function bandFrames(y, sr) {
  const N = 2048, frames = [], re = new Float64Array(N), im = new Float64Array(N);
  const bandOf = new Int32Array(N / 2).fill(-1);
  for (let k = 1; k < N / 2; k++) { const f = (k * sr) / N; for (let b = 0; b < BAND_EDGES.length - 1; b++) if (f >= BAND_EDGES[b] && f < BAND_EDGES[b + 1]) bandOf[k] = b; }
  for (let s = 0; s + N <= y.length; s += N / 2) {
    for (let i = 0; i < N; i++) { re[i] = y[s + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N)); im[i] = 0; }
    fftInPlace(re, im);
    const bands = new Float64Array(BAND_EDGES.length - 1);
    for (let k = 1; k < N / 2; k++) if (bandOf[k] >= 0) bands[bandOf[k]] += re[k] * re[k] + im[k] * im[k];
    frames.push(bands);
  }
  return frames;
}
function compareSpectra(ref, cur, sr) {
  const A = bandFrames(ref, sr), B = bandFrames(cur, sr);
  let top = 0; for (const f of A) for (const v of f) top = Math.max(top, v);
  let sum = 0, n = 0, wSum = 0, w = 0;
  for (let t = 0; t < Math.min(A.length, B.length); t++) for (let b = 0; b < A[t].length; b++) {
    if (A[t][b] < top * 1e-5) continue;                       // bands more than 50 dB below the strongest band-frame are ignored
    const d = Math.abs(10 * Math.log10((B[t][b] + top * 1e-9) / (A[t][b] + top * 1e-9)));
    sum += d; n++; wSum += d * A[t][b]; w += A[t][b];
  }
  const level = (y) => { const out = []; for (let s = 0; s + 240 <= y.length; s += 240) { let e = 0; for (let i = s; i < s + 240; i++) e += y[i] * y[i]; out.push(e / 240); } return out; };
  const la = level(ref), lb = level(cur), floor = Math.max(...la) * 1e-4, diffs = [];
  for (let i = 0; i < Math.min(la.length, lb.length); i++) if (la[i] > floor) diffs.push(Math.abs(10 * Math.log10((lb[i] + floor * 1e-3) / (la[i] + floor * 1e-3))));
  diffs.sort((x, y) => x - y);
  let ea = 0, eb = 0; for (const v of ref) ea += v * v; for (const v of cur) eb += v * v;
  return { specMean: n ? sum / n : 0, specWeighted: w ? wSum / w : 0, levelP95: diffs.length ? diffs[Math.floor(diffs.length * 0.95)] : 0, overall: Math.abs(10 * Math.log10((eb + 1e-30) / (ea + 1e-30))) };
}

// thresholds (dB) with a margin over measured values
// (measured maxima, with or without the optional song clip: formant off 0.09 / 0.04 / 0.36 / 0.01, formant on 0.31 / 0.14 / 0.94 / 0.08, streaming overall level 0.13;
//  at the slowest tempos, formant off 0.06 / 0.07 / 0.51 / 0.00, formant on 0.22 / 0.16 / 0.51 / 0.01)
const LIMITS_OFF = { specMean: 0.3, specWeighted: 0.2, levelP95: 1.2, overall: 0.1 };
const LIMITS_ON = { specMean: 0.8, specWeighted: 0.5, levelP95: 2.5, overall: 0.3 };
const LIMIT_LIVE_LEVEL = 0.4;
const allFinite = (channels) => channels.every((ch) => ch.every(Number.isFinite));
/** the limits a comparison is over; a value that is not a number counts as over */
const exceeded = (m, limits) => Object.keys(limits).filter((k) => !(m[k] <= limits[k]));
/** render one signal offline with both implementations. Returns { problem } (NaN / Inf on either side) or { m } = compareSpectra of the left channels */
function renderBoth(sig, o) {
  const ref = renderOffline(makeJs, sig, o), cur = renderOffline(makeWasm, sig, o);
  if (!allFinite(ref)) return { problem: "NaN / Inf in the JS output" };
  if (!allFinite(cur)) return { problem: "NaN / Inf in the wasm output" };
  return { m: compareSpectra(ref[0], cur[0], o.sampleRate) };
}
const harmonicTone = (seconds) => { const n = Math.round(48000 * seconds), x = new Float32Array(n); for (let h = 1; h <= 20; h++) for (let i = 0; i < n; i++) x[i] += (0.2 / h) * Math.sin((2 * Math.PI * 220 * h * i) / 48000 + h); return [x]; };
/** signals = { label: channels }, settings = [[tempo, pitch semitones, formant semitones], …] */
function statisticalSection(title, limits, formantEnabled, signals, settings) {
  console.log(`===== ${title} =====`);
  const before = passed, failedBefore = failed;
  const worst = { specMean: 0, specWeighted: 0, levelP95: 0, overall: 0 };
  for (const [label, sig] of Object.entries(signals)) for (const [tempo, pitch, formant] of settings) {
    const { problem, m } = renderBoth(sig, { sampleRate: 48000, tempo, pitchSemitones: pitch, formantSemitones: formant, formantEnabled });
    if (m) for (const k of Object.keys(worst)) worst[k] = Math.max(worst[k], m[k]);
    const over = m ? exceeded(m, limits) : [];
    check(`${label} tempo ${tempo} pitch ${pitch} formant ${formant}`, problem || (over.length ? over.map((k) => `${k} ${m[k].toFixed(2)} dB > ${limits[k]}`).join(", ") : null));
  }
  console.log(`  ${passed - before} passed, ${failed - failedBefore} failed   largest values: mean spectral difference ${worst.specMean.toFixed(2)}, energy-weighted ${worst.specWeighted.toFixed(2)}, short-term level 95th percentile ${worst.levelP95.toFixed(2)}, overall level ${worst.overall.toFixed(2)} dB`);
}
{
  const signals = { "synth mix": synthMix(48000, 2.5, 1), "harmonic tone": harmonicTone(3), noise: noise(48000, 2, 3) };
  const song = songClip(6); if (song) signals["song clip"] = song; else console.log("  (no test/fixtures/song6s48.f32: skipping the song clip)");
  const settings = [[1, 0, 0], [1, 5, 0], [1, -5, 0], [0.5, 0, 0], [0.5, 12, 3], [2, 0, 0], [2, -12, 0], [0.8, 7, -3], [0.3, -4, 0], [4, 0, 0], [1.3, 2.5, 5], [0.25, 0, 0]];
  statisticalSection("A1. wasm vs JS (formant off)", LIMITS_OFF, false, signals, settings);
  statisticalSection("A2. wasm vs JS (formant on)", LIMITS_ON, true, signals, settings);
  // the slowest tempos (0.05 = the lowest the player offers), also with the pitch up: stretch ratios of 20–80, where the analysis hop is 2–8 samples
  const excerpts = { "synth mix": synthMix(48000, 0.5, 1), "harmonic tone": harmonicTone(0.4), noise: noise(48000, 0.4, 3) };
  const slowest = [[0.05, 0, 0], [0.1, 12, 0], [0.05, 24, 0], [0.05, -5, 4]];
  statisticalSection("A3. wasm vs JS at the slowest tempos (formant off)", LIMITS_OFF, false, excerpts, slowest);
  statisticalSection("A3. wasm vs JS at the slowest tempos (formant on)", LIMITS_ON, true, excerpts, slowest);
}
{
  // 96 kHz (the tier with a doubled window)
  const hi = renderBoth(synthMix(96000, 2, 5), { sampleRate: 96000, tempo: 0.8, pitchSemitones: 3 });
  check("96 kHz tempo 0.8 pitch 3", hi.problem || (exceeded(hi.m, { specMean: LIMITS_ON.specMean, overall: LIMITS_ON.overall }).length ? `mean spectral difference ${hi.m.specMean.toFixed(2)}, overall level ${hi.m.overall.toFixed(2)} dB` : null));
  const mono = renderBoth([synthMix(48000, 2, 6)[0]], { sampleRate: 48000, pitchSemitones: -2 });
  check("mono pitch −2", mono.problem || (exceeded(mono.m, { specMean: LIMITS_ON.specMean }).length ? `mean spectral difference ${mono.m.specMean.toFixed(2)}` : null));
}

// ---------------------------------------------------------------- A4. the moment the formant comes back on
// The formant is switched off for a second and on again while sound is passing, and the sound changes character during the off time.
// It is the one place where the envelope estimate starts in the middle of a stream: both sides must start it from the sound of that moment.
// Compared like A2 over the 200 ms that follow the switch-on (from 40 ms, once the frames from before it have left the window).
console.log("===== A4. wasm vs JS, formant off and on again =====");
{
  const before = passed, failedBefore = failed, SPAN = 9600;
  const afterSwitchOn = (makeEngine, sig, pitch) => {
    const channels = sig.length, total = sig[0].length, eng = makeEngine({ channels, sampleRate: 48000, timeRatio: 1, pitchRatio: Math.pow(2, pitch / 12) });
    const parts = []; let produced = 0, onAt = -1;
    for (let block = 0; (block + 1) * 256 <= total; block++) {
      if (block === 150) eng.setFormantEnabled(false);                 // 0.8 s
      if (block === 338) { eng.setFormantEnabled(true); onAt = produced + eng.available(); }   // 1.8 s
      for (let c = 0; c < channels; c++) eng.push(c, sig[c].subarray(block * 256, (block + 1) * 256), 256);
      eng.pump();
      const m = eng.available();
      if (m) { parts.push(eng.read(0, m)); for (let c = 1; c < channels; c++) eng.read(c, m); produced += m; }
    }
    const y = new Float32Array(produced); let off = 0; for (const part of parts) { y.set(part, off); off += part.length; }
    return y.subarray(onAt + 1920, onAt + 1920 + SPAN);
  };
  // the first 1.3 s of one signal, then another
  const joined = (first, second) => first.map((ch, c) => { const out = second[c % second.length].slice(0, 120000); out.set(ch.subarray(0, 62400)); return out; });
  const resonant = (centre, width) => { const x = new Float32Array(120000); for (let h = 1; h <= 40; h++) { const f = 150 * h, a = 0.25 / (1 + ((f - centre) / width) ** 2); for (let i = 0; i < x.length; i++) x[i] += a * Math.sin((2 * Math.PI * f * i) / 48000 + h * h); } return [x]; };
  const signals = {
    "resonance 700 → 2600 Hz": joined(resonant(700, 200), resonant(2600, 300)),
    "harmonic tone → noise": joined(harmonicTone(2.5), noise(48000, 2.5, 3)),
    "noise → synth mix": joined(noise(48000, 2.5, 4), synthMix(48000, 2.5, 1)),
  };
  const song = songClip(6); if (song) signals["synth mix → song clip"] = joined(synthMix(48000, 2.5, 2), song.map((ch) => ch.subarray(96000)));
  // a span this short holds few frames, so one transient decided differently weighs more than in A2: the limits are wider
  // (measured maxima 0.27 / 0.56 / 2.02 / 0.30; one side starting from an envelope of the earlier sound gives up to 3.5 / 1.5 / 3.5 / 0.75)
  const limits = { specMean: 0.8, specWeighted: 0.9, levelP95: 3, overall: 0.5 }, worst = { specMean: 0, specWeighted: 0, levelP95: 0, overall: 0 };
  for (const [label, sig] of Object.entries(signals)) for (const pitch of [5, -7]) {
    const ref = afterSwitchOn(makeJs, sig, pitch), cur = afterSwitchOn(makeWasm, sig, pitch);
    const problem = ref.length !== SPAN || cur.length !== SPAN ? "the run ended too early" : !allFinite([ref, cur]) ? "NaN / Inf in the output" : null;
    const m = problem ? null : compareSpectra(ref, cur, 48000), over = m ? exceeded(m, limits) : [];
    if (m) for (const k of Object.keys(worst)) worst[k] = Math.max(worst[k], m[k]);
    check(`${label}, pitch ${pitch}`, problem || (over.length ? over.map((k) => `${k} ${m[k].toFixed(2)} dB > ${limits[k]}`).join(", ") : null));
  }
  console.log(`  ${passed - before} passed, ${failed - failedBefore} failed   largest values: mean spectral difference ${worst.specMean.toFixed(2)}, energy-weighted ${worst.specWeighted.toFixed(2)}, short-term level 95th percentile ${worst.levelP95.toFixed(2)}, overall level ${worst.overall.toFixed(2)} dB`);
}

// ---------------------------------------------------------------- B. streaming + parameter changes while running
console.log("===== B. streaming + parameter changes while running =====");
const liveBefore = passed;
let worstLevel = 0;
for (let seed = 1; seed <= 30; seed++) {
  const rnd = rng(seed * 7919), pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const sr = pick([48000, 48000, 44100]), channels = pick([1, 2, 2]);
  const src = (seed % 5 === 0 && songClip(3) && sr === 48000) ? songClip(3) : seed % 7 === 0 ? noise(sr, 2.5, seed) : synthMix(sr, 2.5, seed);
  const randomPitch = () => (rnd() < 0.5 ? Math.round(rnd() * 24 - 12) : rnd() * 24 - 12);
  const randomTempo = () => pick([0.25, 0.5, 0.8, 1, 1, 1.25, 2, 3, 4, 0.25 + rnd() * 3.75]);
  let tempo = randomTempo(), pitch = randomPitch(), enabled = rnd() > 0.15, preserve = rnd() < 0.1;
  const options = { channels, sampleRate: sr, timeRatio: 1 / tempo, pitchRatio: Math.pow(2, pitch / 12), formantSemitones: pick([0, 0, 3, -5]),
    formantEnabled: enabled, formantPreserve: preserve, formantStrength: pick([null, null, 0.6]) };
  const name = `seed ${seed} (${sr / 1000}k ${channels}ch tempo ${tempo.toFixed(2)} pitch ${pitch.toFixed(2)})`;
  const a = makeJs(options), b = makeWasm(options), total = src[0].length;
  let problem = null, fed = 0, steps = 0, energyA = 0, energyB = 0;
  while (!problem && (fed < total || a.available() > 0)) {
    steps++;
    if (rnd() < 0.18) {                                   // parameter operations
      const op = Math.floor(rnd() * 5);
      if (op === 0) { tempo = randomTempo(); if (rnd() < 0.5) pitch = randomPitch(); const pr = Math.pow(2, pitch / 12); a.setRatios(1 / tempo, pr); b.setRatios(1 / tempo, pr); }
      else if (op === 1) { const st = pick([0, 2, -3, 7, 12, -12, rnd() * 10 - 5]); a.setFormantSemitones(st); b.setFormantSemitones(st); }
      else if (op === 2) { enabled = !enabled; a.setFormantEnabled(enabled); b.setFormantEnabled(enabled); }
      else if (op === 3) { const s = pick([1, 0.5, 0.25, 0.8]); a.setFormantStrength(s); b.setFormantStrength(s); }
      else { preserve = !preserve; a.setFormantPreserve(preserve); b.setFormantPreserve(preserve); }
    }
    if (fed < total) {
      const n = Math.min(total - fed, pick([64, 128, 256, 512, 512, 1024, 4096, 1 + Math.floor(rnd() * 3000)]));
      for (let c = 0; c < channels; c++) { const chunk = src[c].subarray(fed, fed + n); a.push(c, chunk, n); b.push(c, chunk, n); }
      fed += n;
    } else if (steps % 3 === 0) {                         // once the input is exhausted, pad with zeros to drain
      const z = new Float32Array(512);
      for (let c = 0; c < channels; c++) { a.push(c, z, 512); b.push(c, z, 512); }
      if (a.consumedIn > total + 3 * 8192) break;
    }
    a.pump(); b.pump();
    if (a.available() !== b.available()) { problem = `step ${steps}: readable sample counts differ ${a.available()} vs ${b.available()}`; break; }
    if (a.analysisHop !== b.analysisHop || a.synthesisHop !== b.synthesisHop || a.queuedInput !== b.queuedInput || a.consumedIn !== b.consumedIn
        || a.stagedInput !== b.stagedInput || a.framesProcessed !== b.framesProcessed) { problem = `step ${steps}: state differs (hop / queue / consumed)`; break; }
    const avail = a.available(), want = rnd() < 0.3 ? avail : Math.min(avail, pick([256, 256, 128, 1000, 4096]));
    if (want > 0) for (let c = 0; c < channels && !problem; c++) {
      const x = a.read(c, want), y = b.read(c, want);
      if (x.length !== y.length) problem = `step ${steps}: lengths read differ`;
      for (let i = 0; i < x.length; i++) { energyA += x[i] * x[i]; energyB += y[i] * y[i]; if (!Number.isFinite(x[i]) || !Number.isFinite(y[i])) problem = `step ${steps}: NaN / Inf in the ${Number.isFinite(x[i]) ? "wasm" : "JS"} output`; }
    }
  }
  const level = Math.abs(10 * Math.log10((energyB + 1e-30) / (energyA + 1e-30)));
  worstLevel = Math.max(worstLevel, level);
  check(name, problem || (!(level <= LIMIT_LIVE_LEVEL) ? `overall level difference ${level.toFixed(2)} dB > ${LIMIT_LIVE_LEVEL}` : null));
}
console.log(`  ${passed - liveBefore} passed   largest overall level difference ${worstLevel.toFixed(2)} dB`);

console.log(failed ? `\nsome failed  (${passed} passed, ${failed} failed)` : `\nall passed  (${passed} passed, 0 failed)`);
process.exit(failed ? 1 : 0);
