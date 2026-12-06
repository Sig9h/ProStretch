// separate-worker.js — the stem-separation worker thread: loads the model (ONNX Runtime Web), computes the whole song section by section, and hands back the finished parts as it goes.
//
//   main thread → { type: "run", model: ArrayBuffer (bytes of the .onnx),
//              meta: { family, layout, window, normalized, wave, residual, chunk, nfft, hop, sources } (the model's entry in its source, see stems.js; sources = how many the model outputs),
//              left, right: Float32Array (the whole song at the model's sample rate), rest (see below) }
//            { type: "rest", factor }                                  after each section, pause for "the time it took × factor" (0 = full speed); may arrive while running
//            { type: "stop" }
//   Worker → { type: "ready", ep }                                    whether it uses the GPU (webgpu) or the CPU (wasm)
//            { type: "block", start, count, pcm: Int16Array }           a finished block: [stem][channel] one after another, count samples each;
//                                                                       value = sound ÷ STEM_HEADROOM × 32767 (headroom, see separate-core.js)
//            { type: "progress", done, total, sec }                    sec = seconds taken so far
//            { type: "done", sec } / { type: "stopped" } / { type: "error", message }
//
// Uses the GPU when it can (models without recurrent layers are almost ten times faster) and falls back to the CPU otherwise.
import { SpecCodec, separateSong, STEM_HEADROOM } from "./separate-core.js";

let stop = false, busy = false, rest = 0;      // rest: after each section, pause for "the time this section took × rest" (batch separation's "power saving")

/** build the model: on the GPU when there is one and cpu is not asked for, otherwise (or if that fails) on the CPU */
async function openSession(model, cpu = false) {
  const ort = await import("../vendor/ort/ort.webgpu.min.mjs");
  ort.env.wasm.wasmPaths = new URL("../vendor/ort/", import.meta.url).href;
  ort.env.wasm.numThreads = 1;                       // multithreading needs "cross-origin isolation", which the app's page does not have; measured, these models are no faster multithreaded either
  let gpu = false;
  if (!cpu && self.navigator && navigator.gpu) { try { gpu = !!(await navigator.gpu.requestAdapter()); } catch { gpu = false; } }
  if (gpu) { try { return { ort, ep: "webgpu", session: await ort.InferenceSession.create(model, { executionProviders: ["webgpu"] }) }; } catch { /* cannot be built on the GPU: fall back to the CPU */ } }
  return { ort, ep: "wasm", session: await ort.InferenceSession.create(model, { executionProviders: ["wasm"] }) };
}

self.onmessage = async (e) => {
  const d = e.data;
  if (d.type === "stop") { stop = true; return; }
  if (d.type === "rest") { rest = Math.max(0, +d.factor || 0); return; }
  if (d.type !== "run" || busy) return;
  busy = true; stop = false; rest = Math.max(0, +d.rest || 0);
  try {
    const { meta } = d;
    if (meta.family !== "scnet" && meta.family !== "spec") throw new Error(`unsupported model family: ${meta.family}`);
    // meta.sources = how many sources the model outputs; meta.residual = whether to compute one more, "original minus those" (vocals-only models get the accompaniment this way)
    const codec = new SpecCodec({ layout: meta.layout || "scnet", nfft: meta.nfft, hop: meta.hop, chunk: meta.chunk, sources: meta.sources, window: meta.window, normalized: meta.normalized });
    // keep a copy of the model bytes: models that build on the GPU but turn out to fail when run (see run below) are rebuilt on the CPU with it.
    // A session on the CPU has no use for the copy, so it is dropped at once (a model is tens to hundreds of MB)
    let bytes = d.model, keep = bytes.slice(0); d.model = null;
    let { ort, ep, session } = await openSession(bytes); bytes = null;
    if (ep !== "webgpu") keep = null;
    self.postMessage({ type: "ready", ep });
    // inputs / outputs are recognised by name: spec, wave (the waveform branch, only some models) → out, wave_out; simpler models have just one input and one output with any names
    const names = session.inputNames, outs = session.outputNames, dims = [1, 4, codec.F, codec.T], t0 = performance.now();
    const inSpec = names.includes("spec") ? "spec" : names[0], inWave = meta.wave ? (names.includes("wave") ? "wave" : names[1]) : null;
    const outSpec = outs.includes("out") ? "out" : outs[0], outWave = meta.wave ? (outs.includes("wave_out") ? "wave_out" : outs[1]) : null;
    if (meta.wave && (!inWave || !outWave)) throw new Error("model has no waveform branch");
    const run = async (spec, wave) => {
      const t1 = performance.now();
      const feed = { [inSpec]: new ort.Tensor("float32", spec, dims) };
      if (inWave) feed[inWave] = new ort.Tensor("float32", wave, [1, 2, codec.chunk]);
      let res;
      try { res = await session.run(feed); }
      catch (err) {
        // some models build a session on the GPU but fail when run (measured with BS-RoFormer: one shader needs 11 storage buffers, WebGPU allows at most 10).
        // redo this section on the CPU; only if the CPU fails too does it count as a failure
        if (ep !== "webgpu" || !keep) throw err;
        try { await session.release(); } catch { /* failing to release does not matter */ }
        ({ ort, ep, session } = await openSession(keep, true)); keep = null;
        self.postMessage({ type: "ready", ep });
        const again = { [inSpec]: new ort.Tensor("float32", spec, dims) };
        if (inWave) again[inWave] = new ort.Tensor("float32", wave, [1, 2, codec.chunk]);
        res = await session.run(again);
      }
      // checked like the native side does: 32-bit floats of exactly the expected count (anything else would be decoded into noise or silence)
      const data = await res[outSpec].getData(), wav = outWave ? await res[outWave].getData() : null, waveSize = codec.sources * 2 * codec.chunk;
      if (!(data instanceof Float32Array) || (wav && !(wav instanceof Float32Array))) throw new Error("model output is not 32-bit float");
      if (data.length !== codec.outSize) throw new Error(`model output has ${data.length} values, expected ${codec.outSize}`);
      if (wav && wav.length !== waveSize) throw new Error(`model waveform output has ${wav.length} values, expected ${waveSize}`);
      const ret = wav ? { out: data, wave: wav } : data;
      if (rest > 0) await new Promise((r) => setTimeout(r, Math.min(5000, (performance.now() - t1) * rest)));
      return ret;
    };
    const ok = await separateSong({
      left: d.left, right: d.right, codec, run, needWave: !!meta.wave, residual: !!meta.residual, shouldStop: () => stop,
      onBlock: (start, count, stems) => {
        const pcm = new Int16Array(stems.length * 2 * count);
        let o = 0;
        for (const pair of stems) for (const ch of pair) for (let i = 0; i < count; i++) { const v = (ch[i] * 32767) / STEM_HEADROOM; pcm[o++] = v > 32767 ? 32767 : v < -32768 ? -32768 : Math.round(v); }
        self.postMessage({ type: "block", start, count, pcm }, [pcm.buffer]);
      },
      onProgress: (done, total) => self.postMessage({ type: "progress", done, total, sec: (performance.now() - t0) / 1000 }),
    });
    try { await session.release(); } catch { /* failing to release does not matter */ }
    self.postMessage(ok ? { type: "done", sec: (performance.now() - t0) / 1000 } : { type: "stopped" });
  } catch (err) { self.postMessage({ type: "error", message: String((err && err.message) || err) }); }
  busy = false;
};
