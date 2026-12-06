// worklet-chain.mjs — the playback chain for the Node tests: the real AudioWorklet processor (audio/stretch-worklet.js) and the real render thread
// (audio/render-worker.js) connected in one process. A shim stands in for AudioWorkletGlobalScope and for the Worker's scope, and the two sides talk over
// stand-ins for MessagePort (delivered at once, or late when the test passes its own deliver function).
//
//   import { SR, WASM, msgs, connect, highband } from "./worklet-chain.mjs";
//   const proc = connect({ channels: 2, tempo: 1, pitchSemitones: 0 }, { channels: [left, right] });     // processor + render thread, joined, source loaded
//   proc._onMsg({ type: "play" });
//   proc.process([], [[outL, outR]]);                                       // one quantum (128 samples)
//   msgs                                                                    // what the processor posted to the main thread (progress, ended, free, …)
//   advanceClock(6000)                                                      // simulated time passes with nothing played
//
// Time: the render thread chooses how much to buffer from performance.now() (just after a parameter change, just after an underrun, just after a reset), so the
// clock is simulated here: it advances by one quantum per process() call. A run takes the same path on every machine, however fast, and connect() moves the clock
// far enough ahead that nothing timed carries over from the run before (the module holds one render loop, shared by every run in the process).
import { readFileSync } from "node:fs";

export const SR = 48000;
/** the engine implementation the render thread uses: wasm by default, `node <test file> js` switches to the JS implementation */
export const WASM = process.argv[2] === "js" ? null : readFileSync(new URL("../engine/pro-engine.wasm", import.meta.url));
/** everything the processor posted to the main thread, in order (connect() empties it) */
export const msgs = [];

let clockMs = 0;
Object.defineProperty(globalThis, "performance", { value: { now: () => clockMs }, configurable: true, writable: true });

/** move the simulated clock ahead without playing anything (for what the render thread times: the higher water level after an underrun, …) */
export const advanceClock = (ms) => { clockMs += ms; };

let Registered = null;
globalThis.sampleRate = SR;
globalThis.currentTime = 0;                 // the sound-card clock the processor stamps progress with; tests that look at positions advance it themselves
globalThis.AudioWorkletProcessor = class { constructor() { this.port = { postMessage: (m) => msgs.push(m), onmessage: null }; } };
globalThis.registerProcessor = (name, cls) => { if (name === "stretch-processor") Registered = cls; };     // the same file also registers out-limiter
await import("../audio/stretch-worklet.js");
globalThis.self = { onmessage: null, postMessage: () => {} };
await import("../audio/render-worker.js");

/** the playback processor; every process() call is one quantum of simulated time */
export class Processor extends Registered {
  process(inputs, outputs) { clockMs += (128 / SR) * 1000; return super.process(inputs, outputs); }
}
/** a message from the main thread to the render thread */
export const toWorker = (m) => self.onmessage({ data: m });

/**
 * A pair of connected ports. deliver(fn) decides when a posted message arrives: at once by default (both threads in step);
 * a test that wants messages to arrive late queues fn and calls it some quanta later.
 */
export function makePair(deliver = (fn) => fn()) {
  const side = () => { const p = { onmessage: null, postMessage: (m) => deliver(() => p.peer.onmessage && p.peer.onmessage({ data: m })), start() {}, close() {} }; return p; };
  const a = side(), b = side();
  a.peer = b; b.peer = a;
  return [a, b];
}

/**
 * A processor with a source loaded, joined to the render thread; both are created with the same options (processorOptions: channels, tempo, pitchSemitones, formantSt, …).
 * source = the fields of the processor's "load" message ({ channels, partial?, jump? }). Returns the processor, paused at the start: send "play" with proc._onMsg(…).
 */
export function connect(options, source, pair = makePair()) {
  msgs.length = 0;
  clockMs += 60000;
  const [workletSide, workerSide] = pair;
  const proc = new Processor({ processorOptions: options });
  toWorker({ type: "init", wasm: WASM, port: workerSide, sampleRate: SR, ...options });      // the render thread's init comes before the processor's first message to it
  proc._onMsg({ type: "load", ...source });
  proc._onMsg({ type: "workerPort", port: workletSide });
  return proc;
}

/** y after an 8 kHz high-pass (4th-order Butterworth, two biquads): a steady low signal has nothing up there, and any hard cut does */
export function highband(y) {
  let x = y;
  for (const q of [0.5412, 1.3066]) {
    const w0 = 2 * Math.PI * 8000 / SR, al = Math.sin(w0) / (2 * q), c = Math.cos(w0), a0 = 1 + al;
    const b0 = (1 + c) / 2 / a0, b1 = -(1 + c) / a0, b2 = b0, a1 = -2 * c / a0, a2 = (1 - al) / a0, o = new Float32Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) { const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x[i]; y2 = y1; y1 = v; o[i] = v; }
    x = o;
  }
  return x;
}
