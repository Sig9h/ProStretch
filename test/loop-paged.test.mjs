// loop-paged.test.mjs — a loop on a song played page by page, with its in and out points several pages apart and pages that arrive late (a slow decoder).
// On the way to the out point the pages around the in point must stay in memory: the wrap then joins and carries on at once, with no gap and no underrun.
// (A loop inside one page is covered by loop.test.mjs; this is about which pages are kept.)
// uses the wasm implementation by default; node <this file> js switches to the JS implementation
import { SR, WASM, msgs, connect, highband } from "./worklet-chain.mjs";

const n = SR * 12, L = new Float32Array(n), R = new Float32Array(n);
for (let i = 0; i < n; i++) { const t = i / SR; L[i] = R[i] = 0.2 * Math.sin(2 * Math.PI * 220 * t) + 0.15 * Math.sin(2 * Math.PI * 440 * t) + 0.1 * Math.sin(2 * Math.PI * 880 * t); }
const SIZE = 1 << 16;                      // samples per page (1.4 s)
const LATE = Math.round((1.0 * SR) / 128); // a page arrives this many quanta after it is asked for (1 s)
let failed = 0;

function run(name, { tempo = 1, A = 2, B = 8, seconds = 22 } = {}) {
  const proc = connect({ channels: 2, tempo, pitchSemitones: 0, formantSt: 0 }, { channels: [new Float32Array(128), new Float32Array(128)] });
  proc._onMsg({ type: "loadPaged", length: n, size: SIZE, gen: 1, nch: 2 });
  const due = [];                          // [quantum, page index]
  let seen = 0, asked = 0;
  const serve = (q) => {
    for (; seen < msgs.length; seen++) if (msgs[seen].type === "needPage") { due.push([q + (q < 0 ? 0 : LATE), msgs[seen].i]); asked++; }
    for (let k = 0; k < due.length; k++) if (due[k][0] <= q) { const i = due[k][1], s = i * SIZE; proc._onMsg({ type: "page", i, gen: 1, channels: [L.slice(s, s + SIZE), R.slice(s, s + SIZE)] }); due.splice(k--, 1); }
  };
  serve(-1);                               // the first pages are there before playback starts
  proc._onMsg({ type: "play" });
  proc._onMsg({ type: "loop", a: A * SR, b: B * SR });
  const quanta = Math.round((seconds * SR) / 128), y = new Float32Array(quanta * 128), outL = new Float32Array(128), outR = new Float32Array(128), pos = [];
  for (let q = 0; q < quanta; q++) {
    globalThis.currentTime = (q * 128) / SR;
    const before = msgs.length;
    outL.fill(0); outR.fill(0); proc.process([], [[outL, outR]]); y.set(outL, q * 128);
    for (let i = before; i < msgs.length; i++) if (msgs[i].type === "progress") pos.push(msgs[i].srcPosIn / SR);
    serve(q);
  }
  const hp = highband(y), W = 128, e = [];
  for (let s = 0; s + W <= y.length; s += W) { let a = 0, b = 0; for (let i = s; i < s + W; i++) { a += hp[i] * hp[i]; b += y[i] * y[i]; } e.push([a / W, b / W]); }
  const startup = 150, ref = e.slice(startup).reduce((p, c) => p + c[1], 0) / (e.length - startup);
  const worst = 10 * Math.log10(Math.max(...e.slice(startup).map((v) => v[0])) / ref + 1e-30);
  let silent = 0; for (let q = startup; q < e.length; q++) if (e[q][1] < ref * 1e-2) silent++;
  const under = msgs.filter((m) => m.type === "progress").map((m) => m.under || 0).pop() || 0;
  let wraps = 0; for (let i = 1; i < pos.length; i++) if (pos[i] - pos[i - 1] < -0.2) wraps++;
  const expect = Math.floor((seconds * tempo - B) / (B - A)) + 1;          // the first wrap when the out point is reached, then one per round
  const ok = worst <= -55 && silent === 0 && under === 0 && wraps === expect && Math.max(...pos) <= B + 0.02;
  if (!ok) failed++;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}: high band ${worst.toFixed(1)} dB, silent windows ${silent}, underruns ${under}, wrapped ${wraps} times (expected ${expect}), ${asked} page requests`);
}
console.log(`loop on a paged source (${WASM ? "wasm" : "js"})`);
run("loop 2–8 s, pages 1 s late");
run("loop 2–8 s at 1.5× tempo, pages 1 s late", { tempo: 1.5, seconds: 18 });
run("loop from the very start (0–7 s), pages 1 s late", { A: 0, B: 7 });
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
