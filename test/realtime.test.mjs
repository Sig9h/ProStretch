// realtime.test.mjs — end to end: the AudioWorklet processor + the real render-worker connected in the same process
// ==================================================================================
// The web page's actual playback chain is worklet →(MessagePort)→ render-worker →(MessagePort)→ worklet.
// worklet-chain.mjs emulates AudioWorkletGlobalScope + synchronous message channels; this plays a short tone through the whole chain
// and checks: sound present, no NaN, no underruns reported, correct length, and the "ended" message at the end.
// uses the wasm implementation by default; node <this file> js switches to the JS implementation
import { SR, msgs, connect } from "./worklet-chain.mjs";

// ---- input signal (1 kHz stereo, 2.5 s) ----
const n = Math.round(SR * 2.5);
const L = new Float32Array(n), R = new Float32Array(n);
for (let i = 0; i < n; i++) { const v = 0.5 * Math.sin(2 * Math.PI * 1000 * i / SR); L[i] = v; R[i] = v * 0.8; }

function run(tempo, pitch) {
  const proc = connect({ channels: 2, tempo, pitchSemitones: pitch, formantSt: 0 }, { channels: [L.slice(), R.slice()] });
  proc._onMsg({ type: "play" });

  const outL = new Float32Array(128), outR = new Float32Array(128);
  const outs = [[outL, outR]];
  let total = 0, peak = 0, nan = 0, zero = 0;
  let ended = false;
  const maxQuanta = Math.ceil((n / SR / tempo) / (128 / SR)) + 2000;
  for (let q = 0; q < maxQuanta; q++) {
    outL.fill(0); outR.fill(0);
    proc.process([], outs);
    let rms = 0;
    for (let i = 0; i < 128; i++) {
      const v = outL[i];
      if (!Number.isFinite(v)) nan++;
      const a = Math.abs(v); if (a > peak) peak = a;
      rms += v * v;
    }
    if (rms / 128 < 1e-12) zero++;
    total += 128;
    if (msgs.some((m) => m.type === "ended")) { ended = true; break; }
  }
  // underruns as the processor reports them with progress (the last report before the end)
  const under = msgs.filter((m) => m.type === "progress").map((m) => m.under || 0).pop() || 0;
  const exp = Math.round(n / tempo);
  const okLen = Math.abs(total - exp) < exp * 0.05;
  const ok = okLen && peak > 0.2 && nan === 0 && under === 0 && ended;
  console.log(`tempo=${tempo} pitch=${pitch}: out=${total} (exp≈${exp}) peak=${peak.toFixed(3)} NaN=${nan} ` +
    `silent quanta=${zero} underrun=${under}ms ended=${ended} ${ok ? "OK" : "FAIL"}`);
  return ok;
}

console.log("===== end to end (worklet ⇄ worker) =====");
const r1 = run(1, 0);
const r2 = run(0.5, -3);
const r3 = run(1, 7);
console.log(r1 && r2 && r3 ? "E2E OK" : "E2E FAIL");
process.exit(r1 && r2 && r3 ? 0 : 1);
