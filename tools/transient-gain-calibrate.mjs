// transient-gain-calibrate.mjs — the calibration experiment for the transient gain curve (the data in engine/DESIGN.md §5 comes from it).
//
//   node tools/transient-gain-calibrate.mjs
//
// Method: an isolated noise hit (exponentially decaying white noise, with silence before and after) goes through the vocoder with the transient gain forced to 1;
// it measures how much weaker the energy in the first 2 ms after the onset is than in the input: the amplitude factor needed to restore it is printed beside the engine's curve (transientGainFor).
// Read-only, changes nothing.
import { PhaseVocoder } from "../engine/pro-vocoder.js";
import { transientGainFor } from "../engine/pro-engine-base.js";
const SR = 48000, LEN = SR * 2, AT = SR, WIN = 96;
let seed = 1; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
const burst = new Float32Array(LEN);
for (let i = 0; i < 4800; i++) burst[AT + i] = rnd() * Math.exp(-i / 600);
function render(stretch) {
  const v = new PhaseVocoder(1, SR); v.setRatios(stretch, 1); v.transientGain = 1;
  const Ha = v.analysisHop, out = [];
  for (let p = 0; p + Ha <= LEN; p += Ha) {
    v.inputBlock[0].set(burst.subarray(p, p + Ha)); v.frame();
    for (let i = 0; i < v.outputHop; i++) out.push(v.outputBlock[0][i]);
  }
  return { out, Ha, Hs: v.synthesisHop + v.hopFraction, N: v.frameSize };
}
const energy = (a, from) => { let e = 0; for (let i = from; i < from + WIN; i++) e += a[i] * a[i]; return e; };
console.log("ratio      Ha   Hs/window     curve   measured   diff dB");
for (const s of [1, 1.1, 1.25, 1.5, 1.75, 2, 2.2, 2.5, 3, 3.2, 4, 5, 5.2, 6, 7]) {
  const { out, Ha, Hs, N } = render(s);
  let peak = 0; for (const x of out) if (Math.abs(x) > peak) peak = Math.abs(x);
  let on = 0; while (Math.abs(out[on]) < 0.2 * peak) on++;
  const need = Math.sqrt(energy(burst, AT) / energy(out, on)), curve = transientGainFor(1, Ha, Hs);
  console.log(`${s.toFixed(2).padStart(5)}  ${String(Ha).padStart(6)}  ${(Hs / N).toFixed(4).padStart(10)}     ${curve.toFixed(3)}   ${need.toFixed(3)}      ${(20 * Math.log10(need / curve)).toFixed(2).padStart(6)}`);
}
