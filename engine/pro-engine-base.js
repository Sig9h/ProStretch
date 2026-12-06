// pro-engine-base.js — the Pro engine's interface contract, and the parts shared by both implementations (JS / wasm)
//
// Streaming use (same for both implementations):
//   const engine = createProEngine({ channels: 2, sampleRate: 48000, timeRatio: 1 / tempo, pitchRatio });
//   engine.push(ch, samples, n) …the same amount for every channel… ; engine.pump();
//   const n = engine.available(); engine.readInto(ch, dst, n);   // read the same amount from every channel
//
// A new engine = extend ProEngineBase and implement the members marked "[impl]".

/**
 * Gain compensation for transient frames. The phase-reset frame is incoherent with its neighbours, so the overlap-add is weaker than in steady state and needs a little boost; how much depends on the synthesis hop.
 *
 * Where it comes from (details in engine/DESIGN.md §5):
 * [Röbel 2003] §2.1: frames before the reset frame do not contain the transient, so the reset transient comes out weak; "raise the magnitude of the reset bins by 50%".
 * Under the paper's setup (Hann analysis × Hann synthesis window, hop = window / 8, transient at the window centre), the window weight of all frames ÷ that of the frames containing the transient
 * is exactly 3/2. The windows and hops here are not the paper's, so a smooth, monotonically decreasing curve that depends only on synthesis hop / window length is used,
 * written as a cubic polynomial of ln(gain) in ln(window / synthesis hop):
 *   synthesis hop / window = 0.081 → 2.14, 0.125 → 1.50 (matches the paper), 0.1875 → 1.167, 0.275 → 1.03
 * Different analysis hops with the same synthesis hop give the same value; the 96 kHz tier = the 48 kHz tier with the hop ×2.
 * Away from 1/8 it is an empirical calibration: generalising the paper's window-weight argument to these windows does not reproduce the curve (off by 0.5–1.9 dB);
 * calibrating directly on an isolated noise drum hit (tools/transient-gain-calibrate.mjs) agrees within 0.75 dB for analysis hops 512 and 64.
 * Outside the calibrated range (synthesis hop / window < 0.081 or > 0.275) the end values are held.
 * Compression (synthesis hop < analysis hop: speeding up, pitching down) has no calibration data and uses the value for stretch ratio 1.
 * @param scale window-length multiplier (48 kHz tier = 1, 96 kHz tier = 2, higher = 4)
 */
const TRANSIENT_GAIN_POLY = [-0.1131044257, 0.9457013487, -1.726083129, 0.9245281118];   // cubic → constant term
const TRANSIENT_GAIN_RANGE = [Math.log(4096 / 1126), Math.log(4096 / 332)];             // ln(window / synthesis hop) range covered by calibration data
export function transientGainFor(scale, analysisHop, synthesisHop) {
  const hop = Math.max(synthesisHop, analysisHop);
  const x = Math.min(TRANSIENT_GAIN_RANGE[1], Math.max(TRANSIENT_GAIN_RANGE[0], Math.log((4096 * scale) / hop)));
  let y = 0;
  for (const c of TRANSIENT_GAIN_POLY) y = y * x + c;
  return Math.exp(y);
}

export const MAX_CHANNELS = 8;      // wasm/vocoder.h has the same number (its per-channel tables are that long)

/** A ratio as a caller gave it: anything but a positive finite number counts as 1 (unchanged). A NaN let through would become the hop and the resampling step */
export const cleanRatio = (ratio) => (ratio > 0 && ratio < Infinity ? +ratio : 1);

/** Non-finite samples (NaN, ±Infinity) in data[from, to) become 0: a single one would spread to every bin of every frame whose window holds it, and into the phases kept between frames */
export function zeroNonFinite(data, from, to) {
  for (let i = from; i < to; i++) if (data[i] - data[i] !== 0) data[i] = 0;
}

export class ProEngineBase {
  /**
   * @param {object} o
   *   channels          1..MAX_CHANNELS (anything else throws)
   *   sampleRate
   *   timeRatio         duration ratio = 1 / tempo multiplier (2 = twice as slow)
   *   pitchRatio        pitch ratio = 2^(semitones/12)
   *   formantSemitones  formant shift (semitones), added on top of "keep in place"
   *   formantEnabled    false = no formant processing at all (timbre follows pitch)
   *   formantPreserve   true = ignore formantSemitones and only keep the formants in place
   *   formantStrength   0..1, null = 1
   */
  constructor({ channels = 2, sampleRate = 48000, pitchRatio = 1, formantSemitones = 0,
                formantEnabled = true, formantPreserve = false } = {}) {
    if (!(Number.isInteger(channels) && channels >= 1 && channels <= MAX_CHANNELS)) throw new RangeError("ProEngine: unsupported channel count " + channels);
    this.channels = channels;
    this.sampleRate = sampleRate;
    this.pitchRatio = cleanRatio(pitchRatio);
    this.formantSemitones = +formantSemitones || 0;
    this.formantEnabled = formantEnabled !== false;
    this.formantPreserve = !!formantPreserve;
  }

  // ---------------------------------------------------------------- [impl] state queries
  /** which implementation: "js" or "wasm" */
  get backend() { throw new Error("not implemented"); }
  /** vocoder window length (samples) */
  get frameSize() { throw new Error("not implemented"); }
  /** current analysis hop: this much input is needed before a frame is processed */
  get analysisHop() { throw new Error("not implemented"); }
  /** current synthesis hop: samples the vocoder produces per frame (before resampling) */
  get synthesisHop() { throw new Error("not implemented"); }
  get framesProcessed() { throw new Error("not implemented"); }
  /** input samples pushed but not yet cut into frames */
  get queuedInput() { throw new Error("not implemented"); }
  /** input samples cut but held for the vocoder's next frame (0 or one analysis hop) */
  get stagedInput() { throw new Error("not implemented"); }
  /** input samples fed to the vocoder (used for playback progress) */
  get consumedIn() { throw new Error("not implemented"); }
  /** output samples available to read (same for every channel) */
  available() { throw new Error("not implemented"); }

  // ---------------------------------------------------------------- [impl] streaming
  /** push samples[0..count) into channel. Non-finite samples go in as 0; a count of 0 or less does nothing */
  push(channel, samples, count) { throw new Error("not implemented"); }
  /** process every whole frame in the input queue; results go to the output queue */
  pump() { throw new Error("not implemented"); }
  /** read at most count samples into dst[0..), return how many were read (read the same amount from every channel) */
  readInto(channel, dst, count) { throw new Error("not implemented"); }
  /** duration ratio, pitch ratio (can change while running); each goes through cleanRatio */
  setRatios(timeRatio, pitchRatio) { throw new Error("not implemented"); }
  /**
   * Back to the just-created state: clears the input / output queues and all vocoder history; parameters (duration ratio, pitch ratio, formant) are kept.
   * The result is identical to a newly created engine with the same parameters. Used instead of creating a new one on seek (the wasm build allocates no new memory):
   * see reset() in audio/render-worker.js.
   */
  reset() { throw new Error("not implemented"); }
  setFormantStrength(strength) { throw new Error("not implemented"); }
  /** a = envelope read-point multiplier, val = pitch ratio (see formant-env.js). Called by _applyFormant */
  _setFormantWarp(a, val) { throw new Error("not implemented"); }

  // ---------------------------------------------------------------- shared
  /** a channel index as a caller gave it; one this engine does not have throws (in the wasm build it would otherwise address memory outside the engine) */
  _channel(channel) {
    if (!(Number.isInteger(channel) && channel >= 0 && channel < this.channels)) throw new RangeError("ProEngine: no channel " + channel);
    return channel;
  }

  /**
   * How many zeros to push after the last input sample so that what it produces comes out, at the current ratios.
   * A sample stays in the analysis window for frameSize / analysisHop frames, and what a frame adds to the output leaves at synthesisHop a frame:
   * the slower of the two has to cross one window; two more hops cover the block held back for the next frame and the frame still being filled.
   * When not compressing (synthesis hop ≥ analysis hop) that is one window + two hops; when compressing, that amount would leave the ending inside
   * at full level (33 ms of it at ×1.5, 230 ms at ×4 two octaves down). Measured with full-level noise that stops dead at the last sample, what is still
   * inside after this padding peaks 35 dB or more below the signal: the skirts of the windows, where rotated phases leave a little energy.
   */
  get tailPadding() {
    const hop = this.analysisHop;
    return Math.ceil(this.frameSize * Math.max(1, hop / this.synthesisHop)) + 2 * hop;
  }

  /** read at most count samples, return a new Float32Array */
  read(channel, count) {
    // available() cannot be used to truncate: it looks at channel 0, which is shorter than the others right after it has been read
    const out = new Float32Array(Math.max(0, count | 0)), n = this.readInto(channel, out, out.length);
    return n < out.length ? out.subarray(0, n) : out;
  }

  setFormantSemitones(semitones) { this.formantSemitones = +semitones || 0; this._applyFormant(); }
  setFormantPreserve(on) { this.formantPreserve = !!on; this._applyFormant(); }
  setFormantEnabled(on) {
    on = !!on;
    if (on === this.formantEnabled) return;
    this.formantEnabled = on;
    this._applyFormant();
  }

  /**
   * Convert the current settings into "how far the formants should move relative to the output".
   * Pitch is done by resampling, which multiplies the formants by pitchRatio as well; to keep them in place they have to be divided back,
   * and formantSemitones is added on top of that.
   */
  _applyFormant() {
    const pitch = this.pitchRatio || 1;
    const shift = !this.formantEnabled ? 1
      : this.formantPreserve ? 1 / pitch
      : Math.pow(2, this.formantSemitones / 12) / pitch;
    // the vocoder works before resampling, so it uses the reciprocal (the "envelope read point" multiplier)
    this._setFormantWarp(1 / shift, pitch);
  }
}

/**
 * Render a whole buffer (same path as streaming).
 * @param createEngine engine factory: (options) => ProEngineBase
 * @param input one Float32Array per channel
 * @param opts  { sampleRate, tempo, pitchSemitones, formantSemitones, formantEnabled, formantPreserve, formantStrength,
 *                normalizeLength: false returns the engine's raw output length (not padded / truncated to input length / tempo) }
 */
export function renderOffline(createEngine, input, { sampleRate = 48000, tempo = 1, pitchSemitones = 0, formantSemitones = 0,
                                                     formantEnabled = true, formantPreserve = false, formantStrength = null,
                                                     normalizeLength = true } = {}) {
  const channels = input.length, inputLength = input[0].length, BLOCK = 512;
  const eng = createEngine({
    channels, sampleRate, timeRatio: 1 / tempo, pitchRatio: Math.pow(2, pitchSemitones / 12),
    formantSemitones, formantEnabled, formantPreserve, formantStrength,
  });
  const parts = [];
  let produced = 0;
  const collect = () => {
    const n = eng.available();
    if (n <= 0) return;
    const part = [];
    for (let c = 0; c < channels; c++) part.push(eng.read(c, n));
    parts.push(part);
    produced += n;
  };

  let fed = 0;
  while (fed + BLOCK <= inputLength) {
    for (let c = 0; c < channels; c++) eng.push(c, input[c].subarray(fed, fed + BLOCK), BLOCK);
    fed += BLOCK;
    eng.pump();
    collect();
  }
  if (fed < inputLength) for (let c = 0; c < channels; c++) eng.push(c, input[c].subarray(fed), inputLength - fed);
  // Pad with zeros to push out the engine's tail: one window + two hops. A compressing engine still holds part of the ending after that (tailPadding is the amount
  // that empties it); only the raw length (normalizeLength: false) would reach that part, the length returned by default ends before it
  const flush = eng.frameSize + 2 * eng.analysisHop;
  for (let pushed = 0; pushed < flush; ) {
    const n = Math.min(BLOCK, flush - pushed), zeros = new Float32Array(n);
    for (let c = 0; c < channels; c++) eng.push(c, zeros, n);
    pushed += n;
    eng.pump();
    collect();
  }
  collect();

  const join = (length) => {
    const out = input.map(() => new Float32Array(length));
    let offset = 0;
    for (const part of parts) {
      const n = Math.min(part[0].length, length - offset);
      if (n <= 0) break;
      for (let c = 0; c < channels; c++) out[c].set(part[c].subarray(0, n), offset);
      offset += n;
    }
    return { out, written: offset };
  };
  if (!normalizeLength) return join(produced).out;

  // The engine produces whole frames, so the length differs slightly from input length / tempo; export needs a predictable length, so pad or truncate here,
  // with a 5 ms fade-out at the cut so half a frame is never chopped hard
  const outputLength = Math.max(0, Math.round(inputLength / tempo));
  const { out, written } = join(outputLength);
  if (written < outputLength || produced > outputLength) {
    const fade = Math.min(Math.round(0.005 * sampleRate), written);
    for (let i = 0; i < fade; i++) {
      const w = 0.5 + 0.5 * Math.cos((Math.PI * (i + 1)) / fade);
      for (let c = 0; c < channels; c++) out[c][written - fade + i] *= w;
    }
  }
  return out;
}
