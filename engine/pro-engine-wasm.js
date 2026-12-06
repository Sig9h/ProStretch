// pro-engine-wasm.js — the Pro engine's wasm implementation (C source in wasm/, same algorithm as pro-engine.js)
//
// Each engine owns one wasm instance: memory on the C side only grows, and when the engine is dropped the instance and its memory are collected together.
// The module (WebAssembly.Module) can be instantiated many times; it is compiled only once.
import { ProEngineBase, transientGainFor, cleanRatio, zeroNonFinite } from "./pro-engine-base.js?v=1";

export class ProEngineWasm extends ProEngineBase {
  /**
   * @param {WebAssembly.Module} module the compiled pro-engine.wasm
   * @param {object} options see ProEngineBase
   */
  constructor(module, options = {}) {
    super(options);
    const x = this.exports = new WebAssembly.Instance(module, {}).exports;
    this.handle = x.engine_new(this.channels, this.sampleRate);
    if (!this.handle) throw new RangeError("ProEngine: unsupported channel count " + this.channels);      // the C side's own limit (the base class has refused the same counts already)
    this.scale = x.engine_frame_size(this.handle) / 4096;
    this.heap = new Float32Array(x.memory.buffer);
    this.timeRatio = cleanRatio(options.timeRatio);
    this.formantStrength = null;
    this._configure();
    if (options.formantStrength != null) this.setFormantStrength(options.formantStrength);
  }

  /** Hand the parameters kept on the JS side to the (new or rebuilt) engine */
  _configure() {
    const x = this.exports;
    x.engine_set_ratios(this.handle, this.timeRatio, this.pitchRatio);
    x.engine_set_transient_gain(this.handle, transientGainFor(this.scale, this.analysisHop, this.synthesisHop));
    if (this.formantStrength != null) x.engine_set_formant_strength(this.handle, this.formantStrength);
    this._applyFormant();
  }

  /** The instance holds only this engine: clear the heap and rebuild in place (no memory is returned to the browser or newly requested) */
  reset() {
    this.handle = this.exports.engine_recreate(this.channels, this.sampleRate);
    this._configure();
  }

  /** Float view of wasm memory. After memory grows the old ArrayBuffer is detached (length 0); fetch it again then */
  _heap() {
    if (this.heap.length === 0) this.heap = new Float32Array(this.exports.memory.buffer);
    return this.heap;
  }

  get backend() { return "wasm"; }
  get frameSize() { return this.exports.engine_frame_size(this.handle); }
  get analysisHop() { return this.exports.engine_analysis_hop(this.handle); }
  get synthesisHop() { return this.exports.engine_synthesis_hop(this.handle); }
  get framesProcessed() { return this.exports.engine_frames_processed(this.handle); }
  get queuedInput() { return this.exports.engine_queued_input(this.handle); }
  get stagedInput() { return this.exports.engine_staged_input(this.handle); }
  get consumedIn() { return this.exports.engine_consumed_input(this.handle); }
  available() { return this.exports.engine_output_length(this.handle, 0); }

  setRatios(timeRatio, pitchRatio) {
    timeRatio = cleanRatio(timeRatio); pitchRatio = cleanRatio(pitchRatio);
    const x = this.exports;
    this.timeRatio = timeRatio;
    x.engine_set_ratios(this.handle, timeRatio, pitchRatio);
    x.engine_set_transient_gain(this.handle, transientGainFor(this.scale, this.analysisHop, this.synthesisHop));
    if (this.pitchRatio !== pitchRatio) { this.pitchRatio = pitchRatio; this._applyFormant(); }
  }
  setFormantStrength(strength) {
    this.formantStrength = Math.max(0, Math.min(1, +strength));
    this.exports.engine_set_formant_strength(this.handle, this.formantStrength);
  }
  _setFormantWarp(a, val) { this.exports.engine_set_formant_warp(this.handle, a, val); }

  push(channel, samples, count) {
    count = Math.min(count | 0, samples.length);
    this._channel(channel);
    if (count <= 0) return;
    const at = this.exports.engine_push_reserve(this.handle, channel, count) >> 2, heap = this._heap();
    heap.set(count === samples.length ? samples : samples.subarray(0, count), at);
    zeroNonFinite(heap, at, at + count);
    this.exports.engine_push_commit(this.handle, channel, count);
  }
  pump() { this.exports.engine_pump(this.handle); }
  readInto(channel, dst, count) {
    const x = this.exports, n = Math.max(0, Math.min(count | 0, dst.length, x.engine_output_length(this.handle, this._channel(channel))));
    if (n === 0) return 0;
    const at = x.engine_read(this.handle, channel, n) >> 2;
    dst.set(this._heap().subarray(at, at + n));
    return n;
  }
}
