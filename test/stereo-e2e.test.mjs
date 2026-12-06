// stereo-e2e.test.mjs — end to end (worklet ⇄ worker, see worklet-chain.mjs): what comes out of the two output channels, and the two stages only some sources and settings reach
//   stereo consistency   identical left and right inputs → outputs must be identical sample for sample;
//                        if they differ, the real-time chain misaligns or decorrelates the channels (heard as flanging / a wandering stereo image)
//   compressor           switched on, it brings a loud tone down and leaves a quiet one alone (engine/compressor.js, the stage after the engine)
//   vocals only          a 4-channel source [rest L, rest R, vocals L, vocals R] goes through two engines, and only the vocal pair gets the formant
// uses the wasm implementation by default; node <this file> js switches to the JS implementation
import { SR, connect } from "./worklet-chain.mjs";

const n = SR * 2;
const tone = new Float32Array(n);
for (let i = 0; i < n; i++) {
  let s = 0;
  for (let h = 1; h * 150 < 6000; h++) {
    const f = h * 150, a = Math.exp(-((f - 700) ** 2) / (2 * 200 * 200));
    s += 0.08 * a * Math.sin((2 * Math.PI * f * i) / SR) / Math.sqrt(h);
  }
  tone[i] = s;
}
const silence = new Float32Array(n);
const QUANTA = 4000;      // more than the 2 s of the source: the tail is included

/** play a source through: source = one array per source channel; gain = what the source is multiplied by */
function run(source, { pitch = 0, formantSt = 0, preserve = false, formantEnabled = true, comp = false, gain = 1 } = {}) {
  const options = { channels: 2, tempo: 1, pitchSemitones: pitch, formantSt, formantPreserve: preserve, formantEnabled, comp };
  const proc = connect(options, { channels: source.map((ch) => ch.map((v) => v * gain)) });
  proc._onMsg({ type: "play" });
  const outL = new Float32Array(128), outR = new Float32Array(128), accL = new Float32Array(QUANTA * 128), accR = new Float32Array(QUANTA * 128);
  for (let q = 0; q < QUANTA; q++) {
    outL.fill(0); outR.fill(0);
    proc.process([], [[outL, outR]]);
    accL.set(outL, q * 128); accR.set(outR, q * 128);
  }
  return [accL, accR];
}
const rms = (x, from = 0, to = x.length) => { let e = 0; for (let i = from; i < to; i++) e += x[i] * x[i]; return Math.sqrt(e / (to - from)); };
const peakOf = (x) => { let m = 0; for (const v of x) { const a = Math.abs(v); if (!(a <= m)) m = a; } return m; };      // NaN ends up as the peak
/** the largest difference between two outputs, relative to the first one's level */
const apart = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) d = Math.max(d, Math.abs(a[i] - b[i])); return d / (rms(a) + 1e-10); };
let ok = true;
const check = (name, cond, detail) => { if (!cond) ok = false; console.log(`${name.padEnd(64)} ${detail}  ${cond ? "OK" : "FAIL"}`); };

console.log("stereo consistency: left = right in → left = right out");
for (const [name, o] of [["pitch 0  fmt 0", {}], ["pitch 0  fmt +8", { formantSt: 8 }], ["pitch +2 fmt +8", { pitch: 2, formantSt: 8 }], ["pitch +2 fmt 0", { pitch: 2 }],
  ["pitch +2 preserve", { pitch: 2, preserve: true }], ["pitch +2 fmt +8, loud, compressor on", { pitch: 2, formantSt: 8, comp: true, gain: 8 }]]) {
  const [a, b] = run([tone, tone], o), rel = apart(a, b);
  check(name, rel < 0.01 && rms(a) > 0.01, `relative difference=${(rel * 100).toFixed(3)}%`);
}

console.log("\ncompressor");
{
  // a steady chord with peaks around 0.8 (above the −6 dBFS threshold) is brought down; the same chord 12 dB lower stays below the knee and passes unchanged
  const chord = new Float32Array(n); for (let i = 0; i < n; i++) chord[i] = 0.5 * Math.sin((2 * Math.PI * 220 * i) / SR) + 0.3 * Math.sin((2 * Math.PI * 330 * i) / SR);
  const from = SR * 0.5, to = SR * 1.5;
  const loudOff = run([chord, chord])[0], loudOn = run([chord, chord], { comp: true })[0];
  const cut = 20 * Math.log10(rms(loudOn, from, to) / rms(loudOff, from, to));
  check("loud chord: level reduced, peak lower, no NaN", cut < -1 && cut > -6 && peakOf(loudOn) < peakOf(loudOff) && Number.isFinite(peakOf(loudOn)),
    `level ${cut.toFixed(2)} dB, peak ${peakOf(loudOff).toFixed(3)} → ${peakOf(loudOn).toFixed(3)}`);
  const quietOff = run([chord, chord], { gain: 0.25 })[0], quietOn = run([chord, chord], { gain: 0.25, comp: true })[0], rel = apart(quietOff, quietOn);
  check("quiet chord (below the knee): unchanged", rms(quietOff) > 0.01 && rel < 1e-5, `relative difference=${rel.toExponential(1)}`);
}

console.log("\nvocals only (4-channel source, two engines)");
{
  // the rest pair never gets the formant: with the tone in the rest pair, a formant shift changes nothing, and the output is that of a 2-channel source with the formant off
  const plain = run([tone, tone], { pitch: 2, formantEnabled: false })[0], shifted = run([tone, tone], { pitch: 2, formantSt: 7 })[0];
  const inRest = run([tone, tone, silence, silence], { pitch: 2, formantSt: 7 })[0], inVocals = run([silence, silence, tone, tone], { pitch: 2, formantSt: 7 })[0];
  check("the two 2-channel references differ (formant off / +7)", apart(plain, shifted) > 0.1, `relative difference=${(apart(plain, shifted) * 100).toFixed(1)}%`);
  check("tone in the rest pair, formant +7: equals formant off", apart(plain, inRest) < 1e-4, `relative difference=${apart(plain, inRest).toExponential(1)}`);
  check("tone in the vocal pair, formant +7: equals the 2-channel formant +7", apart(shifted, inVocals) < 1e-4, `relative difference=${apart(shifted, inVocals).toExponential(1)}`);
  // both pairs carry sound: the output is the sum of the two engines
  const both = run([tone, tone, tone, tone], { pitch: 2, formantSt: 7 })[0];
  let d = 0; for (let i = 0; i < both.length; i++) d = Math.max(d, Math.abs(both[i] - (plain[i] + shifted[i])));
  check("tone in both pairs: the sum of the two", d / rms(both) < 1e-3, `relative difference=${(d / rms(both)).toExponential(1)}`);
}
console.log(ok ? "\nSTEREO E2E OK" : "\nSTEREO E2E FAIL");
process.exit(ok ? 0 : 1);
