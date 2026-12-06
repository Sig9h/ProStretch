// engine-args.test.mjs — what the engine does with arguments a caller should not have given, and how much padding empties it at the end of a song.
// Both implementations in one run (JS, then wasm): the checks on arguments live in the wrappers, and each wrapper has its own copy of some of them.
//   · ratios: NaN, 0, a negative number or ±Infinity count as 1, in the constructor and in setRatios;
//   · samples: NaN and ±Infinity go in as 0, and the caller's array is left as it was;
//   · push with a count of 0 or less does nothing;
//   · a channel the engine does not have, and 0 or 9 channels, throw RangeError;
//   · tailPadding: after that many zeros, what is still inside is at least 35 dB below the signal.
//   node test/engine-args.test.mjs
import fs from "node:fs";
import { ProEngine, ProEngineWasm } from "../engine/index.js";

const wasmModule = new WebAssembly.Module(fs.readFileSync(new URL("../engine/pro-engine.wasm", import.meta.url)));
const BACKENDS = { js: (options) => new ProEngine(options), wasm: (options) => new ProEngineWasm(wasmModule, options) };
const SR = 48000;
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${name}${detail ? "  " + detail : ""}`);
  cond ? pass++ : fail++;
};
const noise = (n, seed, amp = 0.5) => { const x = new Float32Array(n); for (let i = 0; i < n; i++) { seed = (seed * 1664525 + 1013904223) >>> 0; x[i] = (seed / 4294967296 - 0.5) * 2 * amp; } return x; };
const tone = (n) => { const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = 0.4 * Math.sin((2 * Math.PI * 330 * i) / SR) + 0.2 * Math.sin((2 * Math.PI * 1234 * i) / SR); return x; };
/** feed src in blocks of 512 (after `before`, if given, has been applied) and return everything read from every channel, one after the other */
function feed(eng, src, before = null) {
  const out = [];
  if (before) before(eng);
  for (let at = 0; at + 512 <= src.length; at += 512) {
    for (let c = 0; c < eng.channels; c++) eng.push(c, src.subarray(at, at + 512), 512);
    eng.pump();
    const m = eng.available();
    if (m) for (let c = 0; c < eng.channels; c++) out.push(...eng.read(c, m));
  }
  return out;
}
const same = (a, b) => a.length === b.length && a.length > 0 && a.every((v, i) => v === b[i]);
const throwsRange = (fn) => { try { fn(); } catch (err) { return err instanceof RangeError; } return false; };

for (const [backend, make] of Object.entries(BACKENDS)) {
  console.log(`===== arguments (${backend}) =====`);
  const x = tone(SR);

  // ratios
  {
    const plain = feed(make({ channels: 2, sampleRate: SR, timeRatio: 1, pitchRatio: 1 }), x);
    for (const bad of [NaN, 0, -2, Infinity, -Infinity, undefined, "fast"]) {
      const built = make({ channels: 2, sampleRate: SR, timeRatio: bad, pitchRatio: bad });
      const hops = built.analysisHop > 0 && built.synthesisHop > 0;
      ok(`a ratio of ${String(bad)} at creation counts as 1`, hops && same(feed(built, x), plain));
      const changed = feed(make({ channels: 2, sampleRate: SR, timeRatio: 1.7, pitchRatio: 0.8 }), x, (eng) => eng.setRatios(bad, bad));
      ok(`a ratio of ${String(bad)} in setRatios counts as 1`, same(changed, plain));
    }
    // one bad ratio leaves the other alone
    const half = feed(make({ channels: 2, sampleRate: SR, timeRatio: 2, pitchRatio: 1 }), x);
    ok("a bad pitch ratio leaves the duration ratio alone", same(feed(make({ channels: 2, sampleRate: SR, timeRatio: 2, pitchRatio: NaN }), x), half));
  }

  // samples that are not numbers
  {
    const dirty = tone(SR), clean = tone(SR), places = [0, 1, 700, 4096, 20000, 20001, 20002, SR - 513];
    places.forEach((at, k) => { dirty[at] = [NaN, Infinity, -Infinity][k % 3]; clean[at] = 0; });
    const kept = Float32Array.from(dirty);
    const a = feed(make({ channels: 2, sampleRate: SR, timeRatio: 1.3, pitchRatio: 1.2 }), dirty), b = feed(make({ channels: 2, sampleRate: SR, timeRatio: 1.3, pitchRatio: 1.2 }), clean);
    ok("NaN and ±Infinity samples go in as 0", same(a, b) && a.every(Number.isFinite), `${a.length} output samples compared`);
    ok("the caller's array keeps its values", dirty.every((v, i) => Object.is(v, kept[i])));
  }

  // counts
  {
    const eng = make({ channels: 2, sampleRate: SR });
    for (const count of [0, -1, -4096, NaN]) { eng.push(0, x, count); eng.push(1, x, count); }
    eng.pump();
    ok("push with a count of 0 or less (or NaN) does nothing", eng.queuedInput === 0 && eng.consumedIn === 0 && eng.available() === 0);
    eng.push(0, x.subarray(0, 100), 5000); eng.push(1, x.subarray(0, 100), 5000);
    ok("a count beyond the array takes the array's length", eng.queuedInput === 100, `queued ${eng.queuedInput}`);
    ok("reading with a count of 0 or less returns nothing", eng.read(0, 0).length === 0 && eng.read(0, -5).length === 0 && eng.readInto(1, new Float32Array(8), -1) === 0);
  }

  // channels
  {
    for (const channels of [0, 9, -1, 1.5, NaN, "2"]) ok(`${JSON.stringify(channels)} channels throws RangeError`, throwsRange(() => make({ channels, sampleRate: SR })));
    ok("1 and 8 channels are accepted", make({ channels: 1, sampleRate: SR }).channels === 1 && make({ channels: 8, sampleRate: SR }).channels === 8);
    const eng = make({ channels: 2, sampleRate: SR }), block = new Float32Array(64);
    for (const channel of [2, -1, 0.5, NaN, "0", undefined]) {
      ok(`channel ${JSON.stringify(channel) ?? "undefined"} throws RangeError in push, read and readInto`,
        throwsRange(() => eng.push(channel, block, 64)) && throwsRange(() => eng.read(channel, 1)) && throwsRange(() => eng.readInto(channel, block, 1)));
    }
    ok("nothing was queued by the refused calls", eng.queuedInput === 0);
  }

  // tailPadding: full-level noise that stops dead at its last sample; pad, read everything, then look at what more zeros still bring out
  console.log(`===== tailPadding (${backend}) =====`);
  for (const [tempo, semitones] of [[1, 0], [0.5, 0], [1.5, 0], [2, 0], [4, 0], [1, -12], [1, -24], [4, -24], [1.37, 3.3]]) {
    const eng = make({ channels: 1, sampleRate: SR, timeRatio: 1 / tempo, pitchRatio: Math.pow(2, semitones / 12) }), src = noise(SR / 2, 7), zeros = new Float32Array(512);
    let peakBefore = 0, peakAfter = 0;
    const drain = (after) => { for (let m = eng.available(); m > 0; m = eng.available()) for (const v of eng.read(0, m)) { const a = Math.abs(v); if (after) { if (a > peakAfter) peakAfter = a; } else if (a > peakBefore) peakBefore = a; } };
    for (let at = 0; at < src.length; at += 512) { eng.push(0, src.subarray(at, at + 512), Math.min(512, src.length - at)); eng.pump(); drain(false); }
    const pad = eng.tailPadding;
    for (let pushed = 0; pushed < pad; pushed += 512) { eng.push(0, zeros, Math.min(512, pad - pushed)); eng.pump(); drain(false); }
    for (let pushed = 0; pushed < 6 * eng.frameSize * Math.max(1, tempo); pushed += 512) { eng.push(0, zeros, 512); eng.pump(); drain(true); }
    const left = 20 * Math.log10(peakAfter / peakBefore + 1e-30);
    ok(`tempo ${tempo} pitch ${semitones}: what is left after ${pad} samples of padding`, peakBefore > 0.1 && left <= -35, `${peakAfter === 0 ? "nothing" : left.toFixed(1) + " dB re the signal's peak"} (limit −35)`);
  }
}

console.log(`\n${fail === 0 ? "all passed" : fail + " failed"}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
