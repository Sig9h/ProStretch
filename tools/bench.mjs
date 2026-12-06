// bench.mjs — speed of the Pro engine's two implementations: stereo 48 kHz, time per frame (fastest of several runs) and real-time headroom
// usage: node tools/bench.mjs [seconds=20] [runs=7]
import fs from "node:fs";
import { ProEngine, ProEngineWasm } from "../engine/index.js";

const SR = 48000, SECONDS = +(process.argv[2] ?? 20), ROUNDS = +(process.argv[3] ?? 7), BLOCK = 512;
const wasmModule = new WebAssembly.Module(fs.readFileSync(new URL("../engine/pro-engine.wasm", import.meta.url)));
const backends = { js: (o) => new ProEngine(o), wasm: (o) => new ProEngineWasm(wasmModule, o) };

// material: a synthetic mix with harmonics, noise and drum hits (the two channels slightly different)
const n = SR * SECONDS, input = [new Float32Array(n), new Float32Array(n)];
{ let seed = 12345; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) - 0.5;
  for (let i = 0; i < n; i++) { const t = i / SR; let v = 0; for (let h = 1; h <= 14; h++) v += (0.15 / h) * Math.sin(2 * Math.PI * 147 * h * t + h);
    const hit = Math.exp(-((t * 2) % 1) * 30) * rnd() * 0.8, air = rnd() * 0.02; input[0][i] = v + hit + air; input[1][i] = 0.7 * v + 0.9 * hit - air; } }

function measure(make, tempo, pitchSemitones) {
  let best = Infinity, frames = 0;
  const sink = new Float32Array(1 << 16);
  for (let round = 0; round < ROUNDS; round++) {
    const eng = make({ channels: 2, sampleRate: SR, timeRatio: 1 / tempo, pitchRatio: 2 ** (pitchSemitones / 12) });
    const t0 = performance.now();
    for (let fed = 0; fed + BLOCK <= n; fed += BLOCK) {
      eng.push(0, input[0].subarray(fed, fed + BLOCK), BLOCK); eng.push(1, input[1].subarray(fed, fed + BLOCK), BLOCK);
      eng.pump();
      for (let avail = eng.available(); avail > 0; avail = eng.available()) { const m = Math.min(avail, sink.length); eng.readInto(0, sink, m); eng.readInto(1, sink, m); }
    }
    best = Math.min(best, performance.now() - t0);
    frames = eng.framesProcessed;
  }
  // real-time headroom = how long this material takes to play (input length / tempo factor) ÷ the time spent computing
  return { microsPerFrame: (best * 1000) / frames, realtime: (SECONDS / tempo) * 1000 / best };
}

const cases = [["no pitch shift (formants idle)", 1, 0], ["pitch +5 (formants working)", 1, 5], ["slow 0.25×", 0.25, 0], ["fast 4×", 4, 0], ["fast 2×, pitch −7", 2, -7]];
console.log(`stereo ${SR / 1000} kHz, ${SECONDS} s of material, fastest of ${ROUNDS} runs\n` + "case".padEnd(32) + "JS µs per frame / headroom".padEnd(30) + "wasm µs per frame / headroom".padEnd(30) + "speed-up");
for (const [name, tempo, pitch] of cases) {
  const js = measure(backends.js, tempo, pitch), wasm = measure(backends.wasm, tempo, pitch);
  console.log(name.padEnd(32) + `${js.microsPerFrame.toFixed(0)} / ${js.realtime.toFixed(0)}×`.padEnd(30) + `${wasm.microsPerFrame.toFixed(0)} / ${wasm.realtime.toFixed(0)}×`.padEnd(30) + `${(js.microsPerFrame / wasm.microsPerFrame).toFixed(2)}×`);
}
