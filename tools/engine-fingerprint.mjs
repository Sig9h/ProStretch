// engine-fingerprint.mjs — a fingerprint of the engine's output: a fixed set of inputs and parameters is rendered, and SHA-256 is taken over every bit of the result.
// Run it after editing the engine's comments or tidying its code: an unchanged fingerprint = not one bit of the sound changed.
//   node tools/engine-fingerprint.mjs            print the fingerprint
//   node tools/engine-fingerprint.mjs --save     save it as the baseline (test/fixtures/engine-fingerprint.json)
//   node tools/engine-fingerprint.mjs --check    compare with the baseline, fail if an entry differs, is missing, or is not in the baseline
// What is covered, once per implementation (JS and wasm each have their own entries; their waveforms are not expected to be equal, see test/wasm-equivalence.test.mjs):
//   offline rendering at 96 kHz and 192 kHz (the tiers with 2× and 4× windows), mono (no mid / side coding), formantStrength below 1,
//   three streaming runs (uneven push sizes with ratio and formant changes on the way; reset() in the middle of a stream; mono with both),
//   and offline rendering of 48 kHz stereo over a grid of tempo / pitch / formant settings.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { renderOffline, createProEngine, useProWasm, proBackend } from "../engine/index.js";
const FILE = fileURLToPath(new URL("../test/fixtures/engine-fingerprint.json", import.meta.url));

/** input: deterministic pseudo-random noise hits + a glide + two close sines, different left and right (covers transients, steady tones and stereo) */
function testSignal(sr, seconds) {
  const len = sr * seconds, k = sr / 48000, L = new Float32Array(len), R = new Float32Array(len);
  let seed = 12345; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  for (let i = 0; i < len; i++) {
    const t = i / sr, f = 220 * Math.pow(2, t / 2);
    L[i] = 0.2 * Math.sin(2 * Math.PI * f * t) + 0.15 * Math.sin(2 * Math.PI * 1000 * t);
    R[i] = 0.2 * Math.sin(2 * Math.PI * f * t + 1) + 0.15 * Math.sin(2 * Math.PI * 1007 * t);
  }
  for (let b = 0; b < 8; b++) for (let i = 0; i < 6000 * k; i++) { const v = 0.6 * rnd() * Math.exp(-i / (700 * k)), at = Math.round(b * 0.47 * sr) + i; if (at < len) { L[at] += v; R[at] += 0.7 * v; } }
  return [L, R];
}
const SR = 48000;
const [L, R] = testSignal(SR, 4);
const digest = (channels) => { const h = createHash("sha256"); for (const ch of channels) h.update(new Uint8Array(ch.buffer, ch.byteOffset, ch.byteLength)); return h.digest("hex").slice(0, 32); };

// 48 kHz stereo, offline, fixed parameters
const CASES = [
  { tempo: 1, pitchSemitones: 0 }, { tempo: 0.79, pitchSemitones: -4.5 }, { tempo: 1.3, pitchSemitones: 3 }, { tempo: 0.5, pitchSemitones: 0 },
  { tempo: 0.3, pitchSemitones: 7 }, { tempo: 0.12, pitchSemitones: 0 }, { tempo: 2, pitchSemitones: -12 }, { tempo: 1, pitchSemitones: 5, formantPreserve: true },
  { tempo: 0.9, pitchSemitones: 2, formantSemitones: -3 }, { tempo: 1.1, pitchSemitones: 0, formantEnabled: false },
];
// other sample rates, mono, formantStrength: [label, input, sample rate, parameters]
const HI96 = testSignal(96000, 2), HI192 = testSignal(192000, 2);
const OFFLINE = [
  ["96k", HI96, 96000, { tempo: 0.8, pitchSemitones: 3 }], ["96k", HI96, 96000, { tempo: 1.25, pitchSemitones: -2, formantSemitones: 4 }],
  ["192k", HI192, 192000, { tempo: 0.8, pitchSemitones: 3 }], ["192k", HI192, 192000, { tempo: 1.25, pitchSemitones: -2, formantSemitones: 4 }],
  ["mono", [L], SR, { tempo: 1, pitchSemitones: 0 }], ["mono", [L], SR, { tempo: 0.7, pitchSemitones: 4, formantSemitones: -2 }],
  ["strength", [L, R], SR, { tempo: 1, pitchSemitones: 4, formantStrength: 0.5 }], ["strength", [L, R], SR, { tempo: 0.9, pitchSemitones: -3, formantSemitones: 5, formantStrength: 0.25 }],
];

/**
 * A streaming run: the input goes in in uneven blocks (sizes from a fixed pseudo-random sequence), and each step's action is applied when the samples fed
 * so far reach its mark. Everything read on the way and the tail pushed out at the end is returned, one array per channel.
 * @param steps [[seconds of input fed, (engine, seekTo) => void], …]; seekTo(seconds) moves the read position of the input (used with reset(), as a seek does)
 */
function stream(input, options, seconds, steps) {
  const channels = input.length, eng = createProEngine({ channels, sampleRate: SR, ...options }), parts = input.map(() => []);
  let seed = 2024; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const sizes = [64, 128, 256, 512, 512, 1024, 4096];
  const collect = () => {
    // read in two uneven pieces now and then, so the output queue is also read part-way
    const n = eng.available(), first = rnd() < 0.3 ? Math.floor(n * rnd()) : n;
    for (const count of [first, n - first]) if (count > 0) for (let c = 0; c < channels; c++) parts[c].push(eng.read(c, count));
  };
  const total = Math.round(seconds * SR), pending = steps.map(([at, action]) => [Math.round(at * SR), action]);
  let fed = 0, at = 0;
  const seekTo = (sec) => { at = Math.round(sec * SR); };
  while (fed < total) {
    while (pending.length && pending[0][0] <= fed) pending.shift()[1](eng, seekTo);
    const pick = Math.floor(rnd() * (sizes.length + 1)), n = Math.min(total - fed, input[0].length - at, pick < sizes.length ? sizes[pick] : 1 + Math.floor(rnd() * 3000));
    if (n <= 0) throw new Error("the schedule reads past the end of the input");
    for (let c = 0; c < channels; c++) eng.push(c, input[c].subarray(at, at + n), n);
    fed += n; at += n;
    eng.pump(); collect();
  }
  const flush = eng.frameSize + 2 * eng.analysisHop, zeros = new Float32Array(512);
  for (let pushed = 0; pushed < flush; pushed += 512) { for (let c = 0; c < channels; c++) eng.push(c, zeros, 512); eng.pump(); collect(); }
  return parts.map((list) => { const out = new Float32Array(list.reduce((sum, p) => sum + p.length, 0)); let off = 0; for (const p of list) { out.set(p, off); off += p.length; } return out; });
}
const st = (semitones) => Math.pow(2, semitones / 12);
const STREAMS = [
  // ratios across the analysis-hop steps, and every formant control, changed while sound is passing through
  ["stream: ratio and formant changes", () => stream([L, R], { timeRatio: 1, pitchRatio: 1 }, 3, [
    [0.4, (e) => e.setRatios(1 / 0.8, st(3))], [0.8, (e) => e.setFormantSemitones(-4)], [1.2, (e) => e.setRatios(1 / 1.5, st(-5))], [1.5, (e) => e.setFormantPreserve(true)],
    [1.8, (e) => e.setFormantEnabled(false)], [2.1, (e) => { e.setFormantEnabled(true); e.setFormantPreserve(false); e.setFormantStrength(0.5); }],
    [2.4, (e) => e.setRatios(1 / 0.3, 1)], [2.7, (e) => e.setRatios(1, 1)]])],
  // reset() as a seek does it: once with the parameters kept, once followed at once by new ratios
  ["stream: reset in the middle", () => stream([L, R], { timeRatio: 1 / 0.9, pitchRatio: st(2), formantSemitones: 3 }, 3, [
    [1.0, (e, seekTo) => { e.reset(); seekTo(2.5); }], [1.6, (e) => e.setRatios(1 / 1.2, st(2))],
    [2.2, (e, seekTo) => { e.reset(); e.setRatios(1 / 0.6, st(-3)); seekTo(0.3); }]])],
  ["stream: mono, ratio changes and a reset", () => stream([R], { timeRatio: 1 / 1.1, pitchRatio: st(-2) }, 2, [
    [0.5, (e) => e.setRatios(1 / 0.45, st(-2))], [1.0, (e, seekTo) => { e.reset(); seekTo(3); }], [1.4, (e) => e.setRatios(1 / 2, st(7))]])],
];

const out = {};
for (const backend of ["js", "wasm"]) {
  if (backend === "wasm") {
    const bytes = fs.readFileSync(fileURLToPath(new URL("../engine/pro-engine.wasm", import.meta.url)));
    if (!useProWasm(bytes) || proBackend() !== "wasm") throw new Error("the wasm engine did not load");
  }
  for (const [label, input, sampleRate, c] of OFFLINE) out[`${backend} ${label} ${JSON.stringify(c)}`] = digest(renderOffline(input, { sampleRate, ...c }));
  for (const [label, run] of STREAMS) out[`${backend} ${label}`] = digest(run());
  for (const c of CASES) out[`${backend} ${JSON.stringify(c)}`] = digest(renderOffline([L, R], { sampleRate: SR, ...c }));
}
if (process.argv.includes("--save")) { fs.writeFileSync(FILE, JSON.stringify(out, null, 1) + "\n"); console.log(`saved: ${Object.keys(out).length} entries`); }
else if (process.argv.includes("--check")) {
  const base = JSON.parse(fs.readFileSync(FILE, "utf8")); let bad = 0;
  for (const k of Object.keys(base)) {
    if (!(k in out)) { bad++; console.log("in the baseline but not rendered:", k); }
    else if (base[k] !== out[k]) { bad++; console.log("different:", k); }
  }
  for (const k of Object.keys(out)) if (!(k in base)) { bad++; console.log("rendered but not in the baseline (run --save once the new case is settled):", k); }
  console.log(bad ? `${bad} entries changed, missing or new` : `identical to the bit (${Object.keys(base).length} entries)`); process.exit(bad ? 1 : 0);
} else console.log(out);
