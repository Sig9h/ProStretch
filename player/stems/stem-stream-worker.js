// stem-stream-worker.js — the processing thread for "a stem with adjusted parameters": the engine and output stage stay open, audio is fed in block by block,
// and processed blocks are handed back one by one. The state (vocoder phases, compressor and limiter envelopes, EQ filters) is continuous from start to end,
// so sections fetched 10 s at a time are already one continuous sound: no seams and no crossfades needed.
// (Running a separate engine per section from scratch would leave the phases misaligned, needing a fade at each seam; measured, a pitch-shifted stem's level differs by about 2 dB at the seams.)
//
//   main thread → { type: "open", sampleRate, tempo, pitchSemitones, formantSt, formantEnabled, eq: { on, gains }, comp, wasm, drop }
//              drop = output samples to drop at the start (the one-second warm-up fed before when starting mid-song); the engine's and limiters' own delays are computed here and dropped as well
//          → { type: "feed", channels: [L, R], end }      end = the last block: flush out the tail still in the engine and delay lines
//   Worker → { type: "ready" } / { type: "out", channels: [L, R] (may be empty), end } / { type: "error", message }
//
// Processing order (stem-stream.js): engine → compressor → look-ahead limiter → EQ → output limiter (only when the EQ is on).
// The song export (ui/exporter.js) streams through this thread too, via openWorkerStream in stem-mix.js.
import { StemStream } from "./stem-stream.js";

let stream = null;
self.onmessage = (e) => {
  const d = e.data || {};
  try {
    if (d.type === "open") { stream = new StemStream(d); self.postMessage({ type: "ready" }); }
    else if (d.type === "feed") { const out = stream.feed(d.channels, !!d.end); self.postMessage({ type: "out", channels: out, end: !!d.end }, out.map((c) => c.buffer)); }
  } catch (err) {
    self.postMessage({ type: "error", message: err && err.message ? err.message : String(err) });
  }
};
