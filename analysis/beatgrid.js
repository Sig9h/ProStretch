// beatgrid.js — beat grid: converting between "beat number" and "sample position"
//
// Two kinds of grid with exactly the same interface:
//   straight grid (constant tempo): bpm and anchor (the source sample of beat 0). Beat b (fractional or negative allowed) is at anchor + b·beatLength.
//   per-beat grid (tracks with a changing tempo): beats = the position of every beat (element k is beat k, strictly increasing). Linear interpolation between beats;
//     before the first and after the last beat, extrapolated with the beat length at each end. bpm / beatLength are whole-track averages; use bpmAt / beatLengthAt locally.
// Anything that needs "how long is a beat" should use beatLengthAt(position) or span(position, beats), so both kinds of grid are right.
// Bars are optional: beatsPerBar beats per bar, and beats ≡ barOffset (mod beatsPerBar) are the first beat of a bar;
// barOffset null means it is not known which beat is the first.

export class BeatGrid {
  /**
   * @param {number} bpm         beats per minute at the track's original tempo (ignored for a per-beat grid, which uses the average)
   * @param {number} anchor      position of beat 0 (source samples; ignored for a per-beat grid, where it equals beats[0])
   * @param {number} sampleRate  the source's sample rate
   * @param {object} [o]         { beatsPerBar = 4, barOffset = null, beats = null (per-beat grid: the position of every beat) }
   */
  constructor(bpm, anchor, sampleRate, { beatsPerBar = 4, barOffset = null, beats = null } = {}) {
    if (!(sampleRate > 0)) throw new Error(`BeatGrid: bad sampleRate ${sampleRate}`);
    this.sampleRate = sampleRate;
    this.beats = validBeats(beats);
    if (this.beats) {
      const b = this.beats, n = b.length;
      this.anchor = b[0];
      this.beatLength = (b[n - 1] - b[0]) / (n - 1);
      this.bpm = (60 * sampleRate) / this.beatLength;
    } else {
      if (!(bpm > 0 && bpm < Infinity)) throw new Error(`BeatGrid: bad bpm ${bpm}`);
      this.bpm = bpm;
      this.anchor = Number.isFinite(+anchor) ? +anchor : 0;
      /** source samples per beat (the whole-track average for a per-beat grid) */
      this.beatLength = (60 * sampleRate) / bpm;
    }
    this.beatsPerBar = Number.isInteger(beatsPerBar) && beatsPerBar >= 1 && beatsPerBar <= 16 ? beatsPerBar : 4;
    this.barOffset = Number.isInteger(barOffset) ? ((barOffset % this.beatsPerBar) + this.beatsPerBar) % this.beatsPerBar : null;
  }

  /** whether this is a per-beat grid (changing tempo) */
  get variable() { return this.beats !== null; }

  /** position → beat number (fractional) */
  beatAt(position) {
    const b = this.beats;
    if (!b) return (position - this.anchor) / this.beatLength;
    const n = b.length;
    if (position <= b[0]) return (position - b[0]) / (b[1] - b[0]);
    if (position >= b[n - 1]) return n - 1 + (position - b[n - 1]) / (b[n - 1] - b[n - 2]);
    let lo = 0, hi = n - 1;                                  // b[lo] ≤ position < b[hi]
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (b[mid] <= position) lo = mid; else hi = mid; }
    return lo + (position - b[lo]) / (b[hi] - b[lo]);
  }
  /** beat number → position */
  positionOf(beat) {
    const b = this.beats;
    if (!b) return this.anchor + beat * this.beatLength;
    const n = b.length;
    if (beat <= 0) return b[0] + beat * (b[1] - b[0]);
    if (beat >= n - 1) return b[n - 1] + (beat - (n - 1)) * (b[n - 1] - b[n - 2]);
    const k = Math.floor(beat);
    return b[k] + (beat - k) * (b[k + 1] - b[k]);
  }
  /** length of the beat containing position (samples) */
  beatLengthAt(position) {
    if (!this.beats) return this.beatLength;
    const k = Math.floor(this.beatAt(position));
    return this.positionOf(k + 1) - this.positionOf(k);
  }
  /** tempo at position (beats per minute at original tempo) */
  bpmAt(position) { return (60 * this.sampleRate) / this.beatLengthAt(position); }
  /** how many samples beats beats span from position (beats may be negative: backwards) */
  span(position, beats) { return this.positionOf(this.beatAt(position) + beats) - position; }
  /** phase within the beat: 0 = exactly on the beat, 0.5 = halfway between beats, range [0, 1) */
  phaseAt(position) { const b = this.beatAt(position); return b - Math.floor(b); }
  /** the nearest beat */
  nearest(position) { return this.positionOf(Math.round(this.beatAt(position))); }
  /** the last beat not later than position */
  floor(position) { return this.positionOf(Math.floor(this.beatAt(position) + 1e-9)); }
  /** the first beat strictly later than position */
  next(position) { return this.positionOf(Math.floor(this.beatAt(position) + 1e-9) + 1); }

  /** position → bar number (fractional, the first beat of a bar is an integer); null when bars are unknown */
  barAt(position) { return this.barOffset === null ? null : (this.beatAt(position) - this.barOffset) / this.beatsPerBar; }
  /** bar number → position; null when bars are unknown */
  positionOfBar(bar) { return this.barOffset === null ? null : this.positionOf(bar * this.beatsPerBar + this.barOffset); }
  /** the first bar start strictly later than position; null when bars are unknown */
  nextBar(position) {
    const bar = this.barAt(position);
    return bar === null ? null : this.positionOfBar(Math.floor(bar + 1e-9) + 1);
  }

  /** shift the whole grid by samples (manual correction) */
  shifted(samples) {
    const beats = this.beats ? Array.from(this.beats, (x) => x + samples) : null;
    return new BeatGrid(this.bpm, this.anchor + samples, this.sampleRate, { beatsPerBar: this.beatsPerBar, barOffset: this.barOffset, beats });
  }
  /**
   * Change the bpm ("×2 / ÷2", manual fix) keeping beat 0 in place; bar information is dropped. Per-beat grid: exactly ×2 inserts a beat between every two beats,
   * exactly ÷2 keeps every other beat, other factors turn it into a straight grid
   */
  withBpm(bpm) {
    const o = { beatsPerBar: this.beatsPerBar };
    if (this.beats) {
      const r = bpm / this.bpm, b = this.beats;
      if (Math.abs(r - 2) < 1e-6) { const d = []; for (let k = 0; k < b.length - 1; k++) d.push(b[k], (b[k] + b[k + 1]) / 2); d.push(b[b.length - 1]); return new BeatGrid(bpm, b[0], this.sampleRate, { ...o, beats: d }); }
      if (Math.abs(r - 0.5) < 1e-6) return new BeatGrid(bpm, b[0], this.sampleRate, { ...o, beats: Array.from(b).filter((_, k) => k % 2 === 0) });
    }
    return new BeatGrid(bpm, this.anchor, this.sampleRate, o);
  }
  /** a short description: a per-beat grid leaves out the full beat table (thousands of numbers). For the full grid (to store or pass elsewhere) use toData() */
  toJSON() {
    return { bpm: this.bpm, anchor: this.anchor, beatsPerBar: this.beatsPerBar, barOffset: this.barOffset, variable: this.variable };
  }
  toData() { return { ...this.toJSON(), beats: this.beats ? Array.from(this.beats) : null }; }
}

/** whether beats can serve as a per-beat grid: at least two beats, all finite, strictly increasing; if so returns a Float64Array */
function validBeats(beats) {
  if (!beats || typeof beats.length !== "number" || beats.length < 2) return null;
  const b = Float64Array.from(beats);
  for (let k = 0; k < b.length; k++) if (!Number.isFinite(b[k]) || (k > 0 && !(b[k] > b[k - 1]))) return null;
  return b;
}

/** wrap x into [−0.5, 0.5): the difference of two phases, taking the nearer side */
export const wrapHalf = (x) => x - Math.floor(x + 0.5);
