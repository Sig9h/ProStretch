// pro-engine.js — the Pro engine's JS implementation: tempo / pitch / formant
//
// This is the reference implementation, and the fallback when the runtime has no wasm SIMD; the wasm build (wasm/) mirrors it section by section,
// and both produce matching spectra and levels (test/wasm-equivalence.test.mjs). Interface: see pro-engine-base.js.
//
// Signal path:
//   push() input ─→ cut into frames at the analysis hop ─→ PhaseVocoder: stretch time by timeRatio·pitchRatio (pitch unchanged)
//            ─→ stereo decode ─→ resample by pitchRatio: the pitch changes and the duration returns to timeRatio
//            ─→ output queue ─→ readInto()
// The formant is handled inside the vocoder (formant-env.js).
import { ProEngineBase, cleanRatio, zeroNonFinite } from "./pro-engine-base.js?v=1";
import { PhaseVocoder } from "./pro-vocoder.js?v=1";

/** FIFO sample queue (a block of samples can be pushed back to the front) */
class SampleQueue {
  constructor() { this.data = new Float32Array(8192); this.start = 0; this.length = 0; }

  push(samples, count) {
    if (this.start + this.length + count > this.data.length) {
      const grown = new Float32Array(Math.max(this.data.length, (this.length + count) * 2));
      grown.set(this.data.subarray(this.start, this.start + this.length));
      this.data = grown;
      this.start = 0;
    }
    this.data.set(samples.subarray(0, count), this.start + this.length);
    this.length += count;
  }

  /** take the first count samples into dst[0..count) */
  shiftInto(dst, count) {
    dst.set(this.data.subarray(this.start, this.start + count));
    this.start += count;
    this.length -= count;
  }

  /** put samples[0..count) back at the front */
  unshift(samples, count) {
    const merged = new Float32Array(Math.max(8192, (this.length + count) * 2));
    merged.set(samples.subarray(0, count));
    merged.set(this.data.subarray(this.start, this.start + this.length), count);
    this.data = merged;
    this.start = 0;
    this.length += count;
  }
}

/** output ring buffer (capacity doubles when full) */
class OutputRing {
  constructor() { this.data = new Float32Array(65536); this.head = 0; this.length = 0; }

  /** Make room for count more samples (doubling capacity if needed). Afterwards data[(head + length + i) & mask] can be written directly */
  reserve(count) {
    if (this.length + count <= this.data.length) return;
    let size = this.data.length * 2;
    while (size < this.length + count) size *= 2;
    const grown = new Float32Array(size), mask = this.data.length - 1;
    for (let i = 0; i < this.length; i++) grown[i] = this.data[(this.head + i) & mask];
    this.data = grown;
    this.head = 0;
  }

  /** take the first count samples into dst[0..count) */
  readInto(dst, count) {
    const mask = this.data.length - 1;
    for (let i = 0; i < count; i++) dst[i] = this.data[(this.head + i) & mask];
    this.head = (this.head + count) & mask;
    this.length -= count;
  }
}

export class ProEngine extends ProEngineBase {
  /** @param {object} options see ProEngineBase */
  constructor(options = {}) {
    super(options);
    this.timeRatio = cleanRatio(options.timeRatio);
    this.formantStrength = options.formantStrength ?? null;
    this._build();
  }

  /** build all internal state (shared by the constructor and reset) */
  _build() {
    const channels = this.channels;
    this.vocoder = new PhaseVocoder(channels, this.sampleRate);
    this.vocoder.setRatios(this.timeRatio, this.pitchRatio);

    this.queue = Array.from({ length: channels }, () => new SampleQueue());
    // one-frame delay: a freshly cut block is held back and fed to the vocoder on the next frame
    this.staged = Array.from({ length: channels }, () => new Float32Array(this.vocoder.frameSize));
    this.stagedCount = 0;
    this.restage = false;           // the hop just changed: the next pump first re-buffers a block, then continues with frames
    this.output = Array.from({ length: channels }, () => new OutputRing());
    this.consumed = 0;

    // resampler state: 3 history samples per channel + a fractional read position
    // resampleFrom = the step at the end of the previous block: after the pitch ratio changes, the next block's step glides linearly from it to the new value (no jump), so pitch stays continuous
    this.resampleStep = this.resampleFrom = this.pitchRatio;
    this.resamplePosition = new Array(channels).fill(0);
    this.resampleHistory = Array.from({ length: channels }, () => new Float32Array(3));
    this.resampleWork = new Float32Array(3 + this.vocoder.frameSize);

    if (this.formantStrength != null) this.vocoder.formant.setStrength(this.formantStrength);
    this._applyFormant();
  }

  /** the JS build simply rebuilds (allocates memory; it is only the fallback and does not aim for zero allocation on the audio thread) */
  reset() { this._build(); }

  // ---------------------------------------------------------------- state queries
  get backend() { return "js"; }
  get frameSize() { return this.vocoder.frameSize; }
  get analysisHop() { return this.vocoder.analysisHop; }
  get synthesisHop() { return this.vocoder.synthesisHop; }
  get framesProcessed() { return this.vocoder.frameCount; }
  get queuedInput() { return this.queue[0].length; }
  get stagedInput() { return this.stagedCount; }
  get consumedIn() { return this.consumed; }
  available() { return this.output[0].length; }

  // ---------------------------------------------------------------- parameters
  setRatios(timeRatio, pitchRatio) {
    timeRatio = cleanRatio(timeRatio); pitchRatio = cleanRatio(pitchRatio);
    const previousHop = this.vocoder.analysisHop;
    this.timeRatio = timeRatio;
    this.vocoder.setRatios(timeRatio, pitchRatio);
    this.resampleStep = pitchRatio;
    if (this.consumed === 0) this.resampleFrom = pitchRatio;      // nothing has sounded yet (just created / rebuilt): nothing to join, use the new values directly
    if (this.pitchRatio !== pitchRatio) { this.pitchRatio = pitchRatio; this._applyFormant(); }
    if (this.vocoder.analysisHop !== previousHop && this.stagedCount > 0) {
      // the hop changed: the buffered block was cut with the old hop; push it back so the next pump re-cuts it with the new hop
      for (let c = 0; c < this.channels; c++) this.queue[c].unshift(this.staged[c], this.stagedCount);
      this.stagedCount = 0;
      this.restage = true;
    }
  }
  setFormantStrength(strength) {
    this.formantStrength = Math.max(0, Math.min(1, +strength));
    this.vocoder.formant.setStrength(this.formantStrength);
  }
  _setFormantWarp(a, val) { this.vocoder.formant.setWarp(a, val); }

  // ---------------------------------------------------------------- streaming
  push(channel, samples, count) {
    const queue = this.queue[this._channel(channel)], n = Math.min(count | 0, samples.length);
    if (n <= 0) return;
    queue.push(samples, n);
    zeroNonFinite(queue.data, queue.start + queue.length - n, queue.start + queue.length);
  }

  /** Process every whole frame in the input queue; results go to the output queue */
  pump() {
    const vocoder = this.vocoder, channels = this.channels;
    for (;;) {
      const hop = vocoder.analysisHop;
      for (let c = 0; c < channels; c++) if (this.queue[c].length < hop) return;
      if (this.restage) {
        // Only refill the buffer, no frame processing: the vocoder's input stays continuous.
        // (Without this step the old buffered content would be fed again, heard as a glitch when the tempo crosses a hop boundary,
        //   and consumedIn would also count one hop too many.)
        for (let c = 0; c < channels; c++) this.queue[c].shiftInto(this.staged[c], hop);
        this.stagedCount = hop;
        this.restage = false;
        continue;
      }
      for (let c = 0; c < channels; c++) {
        vocoder.inputBlock[c].set(this.staged[c].subarray(0, hop));
        this.queue[c].shiftInto(this.staged[c], hop);
      }
      this.stagedCount = hop;
      vocoder.frame();
      this.consumed += hop;

      const produced = vocoder.outputHop;        // how much this frame actually produced (synthesisHop or one more; see pro-vocoder.js)
      if (channels === 2) {
        // the vocoder works on 0.6L+0.4R / 0.6L−0.4R; decode back to left / right here
        const a = vocoder.outputBlock[0], b = vocoder.outputBlock[1];
        for (let i = 0; i < produced; i++) {
          const mid = a[i], side = b[i];
          a[i] = (mid + side) / 1.2;
          b[i] = (mid - side) / 0.8;
        }
      }
      for (let c = 0; c < channels; c++) this._resample(c, vocoder.outputBlock[c], produced);
      this.resampleFrom = this.resampleStep;
    }
  }

  /**
   * Pitch: read with step pitchRatio (four-point cubic Hermite interpolation), results go to the output queue.
   * Content above Nyquist/pitchRatio has already been removed by the vocoder, so no anti-aliasing filter is needed here.
   * Within this block the step glides linearly from resampleFrom to resampleStep (by read position, so all channels follow the same curve).
   */
  _resample(channel, block, count) {
    const from = this.resampleFrom, step = this.resampleStep, slope = (step - from) / count, history = this.resampleHistory[channel], ring = this.output[channel];
    if (this.resampleWork.length < 3 + count) this.resampleWork = new Float32Array(3 + count);
    const s = this.resampleWork;
    s.set(history, 0);
    s.set(block.subarray(0, count), 3);
    ring.reserve(Math.ceil(count / Math.min(from, step)) + 2);
    const data = ring.data, mask = data.length - 1;
    let write = ring.head + ring.length, position = this.resamplePosition[channel];
    while (Math.trunc(position) < count) {
      const p = Math.trunc(position), u = position - p, u2 = u * u, u3 = u2 * u;
      const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u;       // Hermite basis functions
      const h01 = 3 * u2 - 2 * u3, h11 = u3 - u2;
      const s0 = s[p], s1 = s[p + 1], s2 = s[p + 2], s3 = s[p + 3];
      const slope1 = 0.5 * (s2 - s0), slope2 = 0.5 * (s3 - s1);     // slopes at both ends from central differences (Catmull-Rom)
      data[write++ & mask] = s1 * h00 + slope1 * h10 + s2 * h01 + slope2 * h11;
      position += slope === 0 ? step : from + slope * Math.min(position, count);
    }
    ring.length = write - ring.head;
    this.resamplePosition[channel] = position - count;
    history[0] = s[count]; history[1] = s[count + 1]; history[2] = s[count + 2];
  }

  readInto(channel, dst, count) {
    const ring = this.output[this._channel(channel)], n = Math.max(0, Math.min(count | 0, dst.length, ring.length));
    ring.readInto(dst, n);
    return n;
  }
}
