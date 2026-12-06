// param-changes.test.mjs — changing parameters during playback must not click or stumble
//
// Runs the whole chain (worklet ⇄ worker, see worklet-chain.mjs) with a steady chord ≤ 1.4 kHz as input, sending parameter messages continuously at the pace of "dragging a slider".
//   click   there should be nothing above 8 kHz in the output, and any hard cut leaves energy there → must stay below −60 dB while parameters change
//   stumble the level of neighbouring 10.7 ms windows must not jump by more than 2.5 dB, with no silent windows and no underruns
//   dip     tempo and pitch changes leave the level of a steady chord where it was: no 10.7 ms window may fall more than DIP_LIMIT dB below the median before the changes
//           (formant changes move the spectral envelope, so the level legitimately moves with them; the dip is printed for those cases, not judged)
// Two problems that easily creep in: the Worker doing a "fixed fade-in" on every parameter change (clicks),
// and the first frame after a stretch-ratio change advancing its phase by the new ratio (a 1–3 dB level drop).
// uses the wasm implementation by default; node <this file> js switches to the JS implementation
import { SR, msgs, connect, highband } from "./worklet-chain.mjs";

const DIP_LIMIT = -1.2;
const n = SR * 8, L = new Float32Array(n), R = new Float32Array(n);
for (let i = 0; i < n; i++) { const t = i / SR; const v = 0.2 * Math.sin(2 * Math.PI * 220 * t) + 0.15 * Math.sin(2 * Math.PI * 554.37 * t) + 0.12 * Math.sin(2 * Math.PI * 1318.5 * t) + 0.1 * Math.sin(2 * Math.PI * 330 * t); L[i] = v; R[i] = 0.9 * v; }
let failures = 0;
function run(name, schedule, init = {}, { levelHolds = true } = {}) {
  const proc = connect({ channels: 2, tempo: 1, pitchSemitones: 0, formantSt: 0, ...init }, { channels: [L.slice(), R.slice()] });
  proc._onMsg({ type: "play" });
  const quanta = Math.round(4 * SR / 128), y = new Float32Array(quanta * 128), outL = new Float32Array(128), outR = new Float32Array(128), changes = [];
  for (let q = 0; q < quanta; q++) {
    const msg = schedule(q); if (msg) { for (const m of [].concat(msg)) proc._onMsg({ type: "params", ...m }); changes.push(q); }
    outL.fill(0); outR.fill(0); proc.process([], [[outL, outR]]); y.set(outL, q * 128);
  }
  // energy in 2.67 ms windows: [above 8 kHz, whole signal]
  const hp = highband(y), W = 128, e = [];
  for (let s = 0; s + W <= y.length; s += W) { let a = 0, b = 0; for (let i = s; i < s + W; i++) { a += hp[i] * hp[i]; b += y[i] * y[i]; } e.push([a / W, b / W]); }
  const ref = e.slice(100).reduce((p, c) => p + c[1], 0) / (e.length - 100);          // average signal power
  const db = (v) => 10 * Math.log10(v / ref + 1e-30);
  const startup = 120;                                                                // skip the silence / attack at the start
  const first = changes.length ? changes[0] : e.length, lastC = changes.length ? changes[changes.length - 1] : 0;
  const base = Math.max(...e.slice(startup, Math.max(startup + 1, first - 5)).map((v) => v[0]));
  const during = e.slice(first, Math.min(e.length, lastC + 60)).map((v) => v[0]);
  const worst = during.length ? Math.max(...during) : 0;
  // level continuity: the level in 10.7 ms windows (4 quanta); while parameters change, the deepest drop below the median before the changes and the largest step between neighbours
  const lv = []; for (let q = 0; q + 4 <= e.length; q += 4) lv.push(10 * Math.log10((e[q][1] + e[q + 1][1] + e[q + 2][1] + e[q + 3][1]) / 4 + 1e-30));
  const pre = lv.slice(startup / 4, Math.max(startup / 4 + 1, Math.floor(first / 4) - 2)).sort((a, b) => a - b), med = pre[pre.length >> 1];
  const dur = lv.slice(Math.floor(first / 4), Math.min(lv.length, Math.floor(lastC / 4) + 15));
  const dip = dur.length ? Math.min(0, Math.min(...dur) - med) : 0;
  let jump = 0; for (let i = 1; i < dur.length; i++) jump = Math.max(jump, Math.abs(dur[i] - dur[i - 1]));
  let silent = 0; for (let q = startup; q < e.length; q++) if (e[q][1] < ref * 1e-3) silent++;
  const under = msgs.filter((m) => m.type === "progress").map((m) => m.under || 0).pop() || 0;
  const ok = db(worst) <= -60 && jump <= 2.5 && silent === 0 && under === 0 && (!levelHolds || dip >= DIP_LIMIT);
  if (!ok) failures++;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name.padEnd(38)} high band ${changes.length ? db(worst).toFixed(0) : "—"} dB (before changes ${db(base).toFixed(0)})  level jump ${jump.toFixed(1)} dB  deepest dip ${dip.toFixed(1)} dB${levelHolds ? "" : " (not judged)"}  silent windows ${silent}  underruns ${under} ms`);
}
const every = (q0, step, count, f) => (q) => (q >= q0 && (q - q0) % step === 0 && (q - q0) / step < count ? f((q - q0) / step) : null);
run("no changes (control)", () => null);
run("pitch 0→+5, 0.1 semitone at a time", every(400, 6, 50, (i) => ({ pitchSemitones: (i + 1) * 0.1 })));
run("pitch in whole steps 0→+5→−5", every(400, 40, 15, (i) => ({ pitchSemitones: i < 5 ? i + 1 : 5 - (i - 4) })));
run("tempo 1→0.4, 0.02 at a time", every(400, 6, 30, (i) => ({ tempo: 1 - (i + 1) * 0.02 })));
run("tempo 1→2.5, 0.05 at a time", every(400, 6, 30, (i) => ({ tempo: 1 + (i + 1) * 0.05 })));
run("formant 0→+500 cents, 10 at a time", every(400, 6, 50, (i) => ({ formantSt: (i + 1) * 0.1 })), { pitchSemitones: 0 }, { levelHolds: false });
run("formant −300→+300 at pitch +3", every(400, 6, 60, (i) => ({ formantSt: -3 + (i + 1) * 0.1 })), { pitchSemitones: 3 }, { levelHolds: false });
run("formant switch toggled back and forth", every(400, 60, 8, (i) => ({ formantEnabled: i % 2 === 1 })), { pitchSemitones: 4 }, { levelHolds: false });
console.log(failures ? `\n${failures} failed` : "\nPARAM CHANGES OK");
process.exit(failures ? 1 : 0);
