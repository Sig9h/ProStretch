// loop.test.mjs — loop ranges (wrapping in the playback thread): no clicks or gaps at the seam, and reported positions must cycle within the range
//
// Runs the whole chain (worklet ⇄ worker). The input is a 220 / 440 / 880 Hz chord and the loop range is exactly 1 s (a whole number of periods for all three frequencies),
// so the waveform is naturally continuous after wrapping: energy above 8 kHz = a broken seam.
// uses the wasm implementation by default; node <this file> js switches to the JS implementation
import { SR, WASM, msgs, connect, highband } from "./worklet-chain.mjs";

const n = SR * 12, L = new Float32Array(n), R = new Float32Array(n);
for (let i = 0; i < n; i++) { const t = i / SR; L[i] = R[i] = 0.2 * Math.sin(2 * Math.PI * 220 * t) + 0.15 * Math.sin(2 * Math.PI * 440 * t) + 0.1 * Math.sin(2 * Math.PI * 880 * t); }
let failed = 0;
function run(name, { tempo = 1, pitch = 0, A = 2, B = 3, setAt = 0.5, seconds = 8, offAt = null, partial = 0, extendAt = 0 } = {}) {
  // partial > 0: load only this many seconds of the start first (long MP3s start playing after decoding the start), with the whole song swapped in at extendAt seconds
  const proc = connect({ channels: 2, tempo, pitchSemitones: pitch, formantSt: 0 },
    partial ? { channels: [L.slice(0, partial * SR), R.slice(0, partial * SR)], partial: true } : { channels: [L.slice(), R.slice()] });
  proc._onMsg({ type: "play" });
  const quanta = Math.round(seconds * SR / 128), y = new Float32Array(quanta * 128), outL = new Float32Array(128), outR = new Float32Array(128);
  const pos = [];
  for (let q = 0; q < quanta; q++) {
    globalThis.currentTime = q * 128 / SR;
    if (q === Math.round(setAt * SR / 128)) proc._onMsg({ type: "loop", a: A * SR, b: B * SR });
    if (offAt != null && q === Math.round(offAt * SR / 128)) proc._onMsg({ type: "loop" });
    if (partial && q === Math.round(extendAt * SR / 128)) proc._onMsg({ type: "extend", channels: [L.slice(), R.slice()] });
    const before = msgs.length;
    outL.fill(0); outR.fill(0); proc.process([], [[outL, outR]]); y.set(outL, q * 128);
    for (let i = before; i < msgs.length; i++) if (msgs[i].type === "progress") pos.push([q * 128 / SR, msgs[i].srcPosIn / SR]);
  }
  const hp = highband(y), W = 128, e = [];
  for (let s = 0; s + W <= y.length; s += W) { let a = 0, b = 0; for (let i = s; i < s + W; i++) { a += hp[i] * hp[i]; b += y[i] * y[i]; } e.push([a / W, b / W]); }
  const startup = 150, ref = e.slice(startup).reduce((p, c) => p + c[1], 0) / (e.length - startup);
  const db = (v) => 10 * Math.log10(v / ref + 1e-30);
  const worst = Math.max(...e.slice(startup).map((v) => v[0]));
  let silent = 0; for (let q = startup; q < e.length; q++) if (e[q][1] < ref * 1e-2) silent++;
  const under = msgs.filter((m) => m.type === "progress").map((m) => m.under || 0).pop() || 0;
  // position: once inside the range it stays in [A, B]; the number of wraps matches the time; each wrap goes back exactly one range length
  const maxPos = Math.max(...pos.map((p) => p[1])), last = pos[pos.length - 1][1];
  let wraps = 0, badStep = 0;
  for (let i = 1; i < pos.length; i++) {
    const d = pos[i][1] - pos[i - 1][1], dt = pos[i][0] - pos[i - 1][0];
    if (d < -0.2) { wraps++; if (Math.abs(d + (B - A) - dt * tempo) > 0.03) badStep++; }
    else if (Math.abs(d - dt * tempo) > 0.03 && pos[i - 1][0] > 0.6) badStep++;
  }
  const ended = msgs.some((m) => m.type === "ended");
  let ok, extra;
  if (offAt == null) {
    const expect = Math.floor((seconds * tempo - B) / (B - A) + 0.5);
    ok = db(worst) <= -55 && silent === 0 && under === 0 && maxPos <= B + 0.02 && Math.abs(wraps - expect) <= 1 && wraps >= 2 && badStep === 0 && !ended;
    extra = `wrapped ${wraps} times (expected about ${expect}), furthest ${maxPos.toFixed(3)} s`;
  } else {
    ok = db(worst) <= -55 && silent === 0 && under === 0 && last > B + 0.5 && badStep === 0;
    extra = `after cancelling, played on to ${last.toFixed(2)} s, having wrapped ${wraps} times`;
  }
  if (!ok) failed++;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}: high band ${db(worst).toFixed(1)} dB, silent windows ${silent}, underruns ${under}, bad position steps ${badStep}, ${extra}`);
}
console.log(`loop range (${WASM ? "wasm" : "js"})`);
run("loop 2–3 s at original tempo");
run("loop at 1.25× tempo", { tempo: 1.25 });
run("0.8× tempo + up 3 semitones", { tempo: 0.8, pitch: 3 });
run("cancel after a few rounds: plays on", { offAt: 5.2 });
// the case to guard against: the out point clamped to "the current length" (1.5 s) → an invalid range, the loop dropped, and playback running on after the whole song arrives
run("loop 2–3 s set when only the first 1.5 s is loaded, whole song arrives 1 s later", { partial: 1.5, setAt: 0.5, extendAt: 1.0 });
run("loop 2–3 s set when only the first 2.5 s is loaded (out point not there yet)", { partial: 2.5, setAt: 0.5, extendAt: 1.2 });
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
