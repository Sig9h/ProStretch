// formant-e2e.test.mjs — end to end: whether setting the formant in the worklet (constructor options + messages while running) really changes the output
// Runs the whole chain (worklet ⇄ worker, see worklet-chain.mjs). The same vowel-like tone is played with different formant settings and the outputs are compared:
//   a setting given at creation must change the sound; a message sent while playing must leave what was played before it untouched and change what comes after;
//   "preserve" must differ from a formant shift, whether it is given at creation or switched on by a message.
// uses the wasm implementation by default; node <this file> js switches to the JS implementation
import { SR, msgs, connect } from "./worklet-chain.mjs";

const n = Math.round(SR * 2.0);
const L = new Float32Array(n), R = new Float32Array(n);
// vowel-like harmonics (to observe the formant), left and right identical → easy to compare sample by sample
for (let i = 0; i < n; i++) {
  let s = 0;
  for (let h = 1; h * 150 < 6000; h++) {
    const f = h * 150, a = Math.exp(-((f - 700) ** 2) / (2 * 200 * 200)) + 0.5 * Math.exp(-((f - 1300) ** 2) / (2 * 250 * 250));
    s += 0.08 * a * Math.sin((2 * Math.PI * f * i) / SR) / Math.sqrt(h);
  }
  L[i] = s; R[i] = s;
}

const CHANGE_AT = Math.round(0.6 * SR / 128);      // the quantum at which the message of a "while running" case is sent
const BEFORE = CHANGE_AT * 128;                    // samples played before it
const SETTLED = Math.round(1.3 * SR);              // by here the buffered audio rendered with the old setting has played and the new setting has taken over

/** play the tone through; live = a "params" message sent after CHANGE_AT quanta of playback */
function run({ formantSt = 0, pitch = 0, preserve = false, live = null } = {}) {
  const proc = connect({ channels: 2, tempo: 1, pitchSemitones: pitch, formantSt, formantPreserve: preserve }, { channels: [L.slice(), R.slice()] });
  proc._onMsg({ type: "play" });

  const outL = new Float32Array(128), outR = new Float32Array(128);
  const outs = [[outL, outR]];
  const acc = [];
  let peak = 0, nan = 0;
  const maxQ = Math.ceil((n / SR) / (128 / SR)) + 3000;
  for (let q = 0; q < maxQ; q++) {
    if (live && q === CHANGE_AT) proc._onMsg({ type: "params", ...live });
    outL.fill(0); outR.fill(0);
    proc.process([], outs);
    for (let i = 0; i < 128; i++) {
      const v = outL[i];
      if (!Number.isFinite(v)) nan++;
      const a = Math.abs(v); if (a > peak) peak = a;
      acc.push(v);
    }
    if (msgs.some((m) => m.type === "ended")) break;
  }
  return { out: Float32Array.from(acc), peak, nan };
}
/** how far y is from x over samples [from, to): difference energy relative to x's energy, in dB (−Infinity = identical) */
function diff(x, y, from = 0, to = Infinity) {
  const end = Math.min(x.out.length, y.out.length, to);
  let d = 0, s = 0;
  for (let i = from; i < end; i++) { const t = x.out[i] - y.out[i]; d += t * t; s += x.out[i] * x.out[i]; }
  return 10 * Math.log10(d / (s + 1e-20));
}
const DIFFERENT = -20, SAME = -100;                // dB: clearly another sound / the same samples
let failed = 0;
const check = (name, cond, detail) => { if (!cond) failed++; console.log(`  [${cond ? "PASS" : "FAIL"}] ${name}  ${detail}`); };
const dB = (v) => `${v.toFixed(2)} dB`;

const dry = run(), atCreation = run({ formantSt: 7 }), whileRunning = run({ live: { formantSt: 7 } });
check("dry run: sound, no NaN", dry.nan === 0 && dry.peak > 0.05, `n=${dry.out.length} peak=${dry.peak.toFixed(3)} nan=${dry.nan}`);
check("formant +7 at creation: differs from dry", atCreation.nan === 0 && atCreation.peak > 0.05 && diff(dry, atCreation) > DIFFERENT, `peak=${atCreation.peak.toFixed(3)} nan=${atCreation.nan}  vs dry ${dB(diff(dry, atCreation))}`);
check("formant +7 sent while playing: what was played before the message is the dry sound", whileRunning.nan === 0 && diff(dry, whileRunning, 0, BEFORE) < SAME, `vs dry ${dB(diff(dry, whileRunning, 0, BEFORE))}`);
check("formant +7 sent while playing: what comes after differs from dry", diff(dry, whileRunning, SETTLED) > DIFFERENT, `vs dry ${dB(diff(dry, whileRunning, SETTLED))}`);

// preserve: at pitch +5 with a formant shift of +7, "preserve" ignores the shift and keeps the formants in place, so it must sound different from the shifted run
const shifted = run({ pitch: 5, formantSt: 7 }), preserved = run({ pitch: 5, formantSt: 7, preserve: true }), switchedOn = run({ pitch: 5, formantSt: 7, live: { formantPreserve: true } });
check("preserve at creation: differs from the shifted run", shifted.nan === 0 && preserved.nan === 0 && preserved.peak > 0.05 && diff(shifted, preserved) > DIFFERENT, `peak=${preserved.peak.toFixed(3)} nan=${preserved.nan}  vs shifted ${dB(diff(shifted, preserved))}`);
check("preserve switched on while playing: what was played before the message is the shifted sound", switchedOn.nan === 0 && diff(shifted, switchedOn, 0, BEFORE) < SAME, `vs shifted ${dB(diff(shifted, switchedOn, 0, BEFORE))}`);
check("preserve switched on while playing: what comes after differs from the shifted run", diff(shifted, switchedOn, SETTLED) > DIFFERENT, `vs shifted ${dB(diff(shifted, switchedOn, SETTLED))}`);

console.log(failed ? "FORMANT E2E FAIL" : "FORMANT E2E OK");
process.exit(failed ? 1 : 0);
