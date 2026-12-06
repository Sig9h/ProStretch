// engine/index.js — the engine's entry point: playback and export create and drive the engine through this file only.
// Imported on their own, beside it: the output stages (compressor.js, lookahead-limiter.js), and fft.js, which analysis/beat-detect.js and
// player/stems/separate-core.js use as a plain FFT (a change to it reaches them too, and the engine's fingerprint does not cover them).
//
// Pro engine = phase vocoder + formant + resampling. Two implementations with the same interface (see pro-engine-base.js):
//   wasm  SIMD build compiled from C, fast; call useProWasm() with the module first
//   js    plain JS, the reference implementation of the algorithm, and the fallback when wasm SIMD is unavailable
//
//   import { useProWasm, createProEngine, renderOffline } from "./engine/index.js";
//   useProWasm(wasmBytes);                         // optional; without it (or without support) the JS implementation is used
//   const engine = createProEngine({ channels: 2, sampleRate: 48000, timeRatio: 1, pitchRatio: 1.26 });
//   const out = renderOffline(channels, { sampleRate, tempo, pitchSemitones });
import { ProEngine } from "./pro-engine.js?v=1";
import { ProEngineWasm } from "./pro-engine-wasm.js?v=1";
import { renderOffline as renderProOffline } from "./pro-engine-base.js?v=1";

export { ProEngine, ProEngineWasm };

// a minimal module using two SIMD instructions (i8x16.splat, i8x16.popcnt): if it validates, the runtime supports wasm SIMD.
// The module is the SIMD probe of wasm-feature-detect (https://github.com/GoogleChromeLabs/wasm-feature-detect), Apache-2.0, Copyright 2019 Google Inc.
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
let proModule = null;

/**
 * Provide pro-engine.wasm (bytes or a compiled WebAssembly.Module); createProEngine then uses the wasm implementation.
 * Returns false if the runtime lacks wasm SIMD or the module fails to compile; the JS implementation stays in use.
 * Compilation is synchronous: fine inside a Worker / AudioWorklet; on the main thread, get a Module with WebAssembly.compile first and pass that in.
 */
export function useProWasm(bytesOrModule) {
  proModule = null;
  try {
    if (typeof WebAssembly !== "object" || !WebAssembly.validate(SIMD_PROBE)) return false;
    proModule = bytesOrModule instanceof WebAssembly.Module ? bytesOrModule : new WebAssembly.Module(bytesOrModule);
    return true;
  } catch {
    return false;
  }
}

/** which implementation createProEngine will use right now */
export function proBackend() { return proModule ? "wasm" : "js"; }

/** Create a Pro engine (options: see ProEngineBase in pro-engine-base.js) */
export function createProEngine(options) {
  return proModule ? new ProEngineWasm(proModule, options) : new ProEngine(options);
}

/**
 * Render a whole buffer offline (with createProEngine's current implementation).
 * @param channels one Float32Array per channel
 * @param options  see renderOffline in pro-engine-base.js
 */
export function renderOffline(channels, options) {
  return renderProOffline(createProEngine, channels, options);
}
