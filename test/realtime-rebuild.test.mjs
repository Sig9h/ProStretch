// realtime-rebuild.test.mjs — the render thread is replaced in the middle of a song (the main thread builds a new one when it crashes).
// Everything handed to the old thread is lost. The processor must carry on from the position being heard: sound returns, the position does not jump,
// and the song still plays to its end and reports "ended".
// uses the wasm implementation by default; node <this file> js switches to the JS implementation
import { SR, WASM, msgs, connect, makePair, toWorker } from "./worklet-chain.mjs";

const n = Math.round(SR * 3);
const L = new Float32Array(n), R = new Float32Array(n);
for (let i = 0; i < n; i++) { const v = 0.5 * Math.sin(2 * Math.PI * 1000 * i / SR); L[i] = v; R[i] = v * 0.8; }

function run(tempo, crashAtSec) {
  const options = { channels: 2, tempo, pitchSemitones: 0, formantSt: 0 };
  const proc = connect(options, { channels: [L.slice(), R.slice()] });
  proc._onMsg({ type: "play" });
  const outL = new Float32Array(128), outR = new Float32Array(128), outs = [[outL, outR]];
  const crashAt = Math.round((crashAtSec * SR) / 128), maxQuanta = Math.ceil(n / tempo / 128) + 4000;
  let ended = false, nan = 0, loudAfter = 0, quantaAfter = 0, posBefore = 0, posAfter = null;
  const lastPos = () => { const p = msgs.filter((m) => m.type === "progress").pop(); return p ? p.srcPosIn / SR : 0; };
  for (let q = 0; q < maxQuanta && !ended; q++) {
    if (q === crashAt) {
      posBefore = lastPos();
      // the old thread is gone: a new one is created with the same options and joined through a new pair of ports
      const [workletSide, workerSide] = makePair();
      toWorker({ type: "init", wasm: WASM, port: workerSide, sampleRate: SR, ...options });
      proc._onMsg({ type: "workerPort", port: workletSide });
      msgs.length = 0;
    }
    outL.fill(0); outR.fill(0);
    proc.process([], outs);
    let rms = 0;
    for (let i = 0; i < 128; i++) { const v = outL[i]; if (!Number.isFinite(v)) nan++; rms += v * v; }
    if (q > crashAt) { quantaAfter++; if (rms / 128 > 1e-4) loudAfter++; if (posAfter == null && msgs.some((m) => m.type === "progress")) posAfter = lastPos(); }
    ended = q >= crashAt && msgs.some((m) => m.type === "ended");
  }
  // after the replacement: the first position reported is where it was (within 0.1 s), most of what follows has sound, and the song ends
  const remaining = (n / SR - posBefore) / tempo, heardSec = (loudAfter * 128) / SR;
  const ok = ended && nan === 0 && posAfter != null && Math.abs(posAfter - posBefore) < 0.1 && heardSec > remaining * 0.8 && heardSec < remaining + 0.3;
  console.log(`tempo=${tempo}, replaced at ${crashAtSec} s: position ${posBefore.toFixed(3)} → ${posAfter == null ? "none" : posAfter.toFixed(3)} s, ` +
    `sound for ${heardSec.toFixed(2)} s of the remaining ${remaining.toFixed(2)} s, NaN=${nan}, ended=${ended} ${ok ? "OK" : "FAIL"}`);
  return ok;
}

console.log("===== render thread replaced mid-song =====");
const results = [run(1, 1), run(0.5, 1.5), run(2, 0.4)];
const all = results.every(Boolean);
console.log(all ? "REBUILD OK" : "REBUILD FAIL");
process.exit(all ? 0 : 1);
