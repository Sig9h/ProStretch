// aurora.js — the colour wave, drawn on a 2D canvas (what shows where the flowing wave in glow.js cannot start WebGL): three colours, one per frequency band,
// each a vertically mirrored, undulating contour laid along a thin line running from left to right; where they overlap the colours shade into each other.
// Written from scratch, no waveform library. The colours come from --aurora-1..3 (styles/tokens.css); the comments here call them by the built-in defaults:
// blue (lows), pink (mids), teal (highs). The sound-measuring helpers below (bandPoints, AutoGain, Follower, beatSurge, rmsOf, bassRmsOf) also serve glow.js and ui/spectrum.js.
//
// Shape:
//   4 lobes per colour, each with a different width, height and position. A lobe's contour is (1 − a²)² (a = distance from the lobe centre / half-width):
//   round on top, with long thin tips closing onto the centre line. A colour's lobes are summed into one continuous contour.
//   The three contours are then combined into a single silhouette (with a power of 1.6: between "take the tallest" and "sum"), the waists between lobes are filled in
//   and the line is smoothed: the wave is one undulating streamline, filled once.
//
// Motion:
//   every lobe moves in one direction only: it enters from the left of the screen, slowly grows, is tallest in the middle, shrinks while moving right, leaves on the right, and comes back from the left.
//   The three colours move at different speeds (blue slowest, teal fastest), so they stay staggered and the mix of colours keeps changing.
//   Speed follows the song's BPM: a fixed distance per beat, faster for fast songs and slower for slow ones. When the beat position is known the wave surges at the start of each beat
//   and eases until the next; when it is not, a drum hit (an accent) speeds it up slightly, then it settles back.
//
// Colour: sharp outside, blended inside.
//   The silhouette is filled with one left-to-right gradient: at each position the three colours are mixed by how tall each one's contour is there (in linear light, so mixes do not turn grey),
//   the taller colour dominating. Nothing is added or blurred: the outline is one clean line, and the colour inside shifts gradually along it.
//   A vertical gradient makes the fill most solid at the centre line and a little fainter towards top and bottom, and a bright core runs along the middle.
//
// Following the sound:
//   blue = bass (30–250 Hz), pink = mids (250–2500 Hz), teal = highs (2500–14000 Hz); each band splits into 3 sub-bands and every lobe follows one of them
//   (4 lobes on 3 sub-bands: one sub-band drives two lobes).
//   The sound is sampled only 15 times a second (not every frame), and the values go through two smoothing stages before becoming heights: no jitter, it glides.
//   Each colour's overall size uses automatic gain from the peaks / troughs of the last few seconds (so even heavily compressed songs show movement).
//
// Accent highlights:
//   each sample measures how much the spectrum "rose" since the last one (spectral flux, bass-weighted); clearly above the recent average counts as an accent (none for 120 ms after).
//   On an accent all lobes swell together and a very white lens lights up in the middle, fading in about 0.25 s. The silhouette's edge stays clean.
//
//   const wave = new AuroraWave(canvas, glowCanvas);
//   each frame: wave.frame(time (seconds), { freq, sampleRate, bpm, beat (how far into the beat, null if unknown) } (null when paused), { top })
import { DARK } from "../platform/theme.js";

export const AURORA_BANDS = [[30, 250], [250, 2500], [2500, 14000]];   // Hz: blue, pink, teal
export const SUBS = 3;                                    // sub-bands per band
export const SAMPLE_HZ = 15;                              // sound samples per second
// 12 lobes, 4 per colour. c = colour (0 blue, 1 pink, 2 teal); sub = which sub-band of the band it follows (0 lowest);
// o = place within a cycle (0..1, one cycle = from off-screen left to off-screen right); w = half-width (fraction of the screen half-width); h = maximum height (fraction of the available half-height)
export const LOBES = [
  { c: 0, sub: 1, o: 0.08, w: 0.30, h: 0.52 },           // blue: wide and low, underneath
  { c: 0, sub: 0, o: 0.34, w: 0.40, h: 0.64 },
  { c: 0, sub: 2, o: 0.58, w: 0.32, h: 0.56 },
  { c: 0, sub: 1, o: 0.84, w: 0.36, h: 0.60 },
  { c: 1, sub: 1, o: 0.02, w: 0.20, h: 0.70 },           // pink
  { c: 1, sub: 0, o: 0.27, w: 0.27, h: 0.92 },
  { c: 1, sub: 2, o: 0.55, w: 0.18, h: 0.56 },
  { c: 1, sub: 0, o: 0.78, w: 0.23, h: 0.80 },
  { c: 2, sub: 1, o: 0.15, w: 0.18, h: 0.66 },           // teal: narrow and tall
  { c: 2, sub: 0, o: 0.40, w: 0.22, h: 1.00 },
  { c: 2, sub: 2, o: 0.62, w: 0.24, h: 0.80 },
  { c: 2, sub: 2, o: 0.90, w: 0.17, h: 0.60 },
];
export const REACH = 1.3;                                 // a cycle runs from -REACH to +REACH (the screen is -1..1, with a stretch off-screen at each end)
export const PER_BEAT = [0.2, 0.28, 0.38];                // distance per beat (fraction of the screen half-width): the first colour slowest, the third fastest
// when the beat position is known (input.beat = how far into the beat, 0..1): not a steady speed, but a surge at the start of each beat that slows down until the next;
// the total distance per beat is unchanged (PER_BEAT above), just concentrated at the start of the beat. The larger SURGE, the harder the surge
const SURGE = 2.4, SURGE_RATE = 6;
/** how fast to move at this moment of the beat (averaging 1): phase = how far into the beat (0..1) */
export function beatSurge(phase) {
  const mean = 1 + (SURGE * (1 - Math.exp(-SURGE_RATE))) / SURGE_RATE;      // the average of (1 + SURGE·e^(−kφ)) over a beat
  return (1 + SURGE * Math.exp(-SURGE_RATE * Math.max(0, Math.min(1, phase)))) / mean;
}
const BEAT_BOOST = 0.5;                                   // how much faster at most when a drum hit arrives (+50%, back down in about 0.2 s)
const IDLE_RUN = 0.3;                                     // speed while paused (30% of normal)
const EDGE_ALPHA = 0.6;                                   // how solid the fill is at the very top / bottom (the centre line is 1)
const UP = 0.04, DOWN = 0.12;                             // seconds: smoothing time constants (rise / fall), two stages in series
const PEAK_TAU = 3;                                       // seconds: how long the automatic gain remembers
const CONTRAST = [1.8, 1.2, 1.1];                         // how far to spread the movement: the bass is always there and must be spread more for drum hits to show
const IDLE = 0.035;
const FLASH_DECAY = 0.22, REFRACTORY = 0.12;              // seconds: the highlight's fade time constant, and the minimum time between two accents
const UNION = 1.6;                                        // exponent for combining the three contours into the silhouette (larger is closer to "take the tallest", 1 = plain sum)
const WAIST = 0.62;                                       // the waist between lobes is at least this fraction of the nearby average height
const STEP = 3;                                           // sample the contour every few pixels (points are joined with curves, not straight segments)

// ---------------------------------------------------------------- pure functions (for tests)

/** lobe contour: the height (0..1) at abscissa u. center = lobe centre, width = half-width. Round on top, with long thin tips closing to 0 */
export function lobeY(u, center, width) {
  const a = Math.abs(u - center) / width;
  if (!(a < 1)) return 0;
  const k = 1 - a * a;
  return k * k;
}

/**
 * Where a lobe is: pos = how far its colour has moved in total (only grows). Returns { x centre (-REACH..REACH), w half-width, env height factor }.
 * x only grows (moves right); past the right edge off-screen it wraps to the left off-screen, where env is 0 so the jump is invisible.
 * env: 1 in the middle, lower towards the sides, 0 at the screen edges.
 */
export function lobeAt(lobe, pos) {
  const span = 2 * REACH;
  const x = -REACH + ((((lobe.o * span + pos) % span) + span) % span);
  const e = 1 - (x / 1.05) * (x / 1.05);
  return { x, w: lobe.w, env: e > 0 ? Math.pow(e, 1.2) : 0 };
}

/**
 * How fast colour c moves now (screen half-widths / second). bpm = the actual current BPM (after tempo changes; 120 if unknown);
 * beat = the drum hit's remaining push (0..1, 1 just as an accent arrives, quickly falling back to 0).
 */
export function waveSpeed(bpm, c, beat = 0) {
  const b = Number.isFinite(bpm) && bpm > 0 ? Math.min(220, Math.max(50, bpm)) : 120;
  return PER_BEAT[c] * (b / 60) * (1 + BEAT_BOOST * Math.max(0, Math.min(1, beat)));
}

/** soft limiter: almost unchanged when small, approaching 1 gradually when large, never clipped flat */
export function softClip(v) { return v <= 0 ? 0 : v / Math.cbrt(1 + v * v * v); }

/** two-stage smoothing: follows the target, rising fast and falling slowly; a step input gives an S-curve (no corners, no overshoot) */
export class Follower {
  constructor(v = 0, up = UP, down = DOWN) { this.a = v; this.v = v; this.up = up; this.down = down; }
  push(goal, dt) {
    const k = (cur, to) => 1 - Math.exp(-dt / (to > cur ? this.up : this.down));
    this.a += (goal - this.a) * k(this.a, goal);
    this.v += (this.a - this.v) * k(this.v, this.a);
    return this.v;
  }
}

/**
 * Split a band into sub-bands (log-spaced, as many as out's length), each with its energy (0..1, RMS of the bins' byte values).
 * freq: the AnalyserNode's byte spectrum (0..255)
 */
export function bandPoints(freq, sampleRate, [lo, hi], out = new Float32Array(SUBS)) {
  out.fill(0);
  if (!freq || !freq.length) return out;
  const nyq = sampleRate / 2, n = freq.length;
  for (let p = 0; p < out.length; p++) {
    const f0 = lo * Math.pow(hi / lo, p / out.length), f1 = lo * Math.pow(hi / lo, (p + 1) / out.length);
    const a = Math.max(1, Math.floor((f0 / nyq) * n)), b = Math.min(n, Math.max(a + 1, Math.ceil((f1 / nyq) * n)));
    let s = 0;
    for (let i = a; i < b; i++) { const v = freq[i] / 255; s += v * v; }
    out[p] = Math.sqrt(s / (b - a));
  }
  return out;
}

/**
 * RMS of the lows (kick, bass): the time-domain data through a one-pole low-pass (about 150 Hz), measured over the last tail samples (the first part is the filter settling and does not count).
 * The flowing wave uses it to find the kick: in a full mix the overall loudness rises only 2–3 dB on a drum hit, while the low band rises 6 to over 10 dB
 */
export function bassRmsOf(data, sampleRate, tail = 800) {
  if (!data || !data.length) return 0;
  const k = 1 - Math.exp((-2 * Math.PI * 150) / sampleRate);
  let y = 0, s = 0, n = 0;
  const from = Math.max(0, data.length - tail);
  for (let i = 0; i < data.length; i++) { y += (data[i] - y) * k; if (i >= from) { s += y * y; n++; } }
  return n ? Math.sqrt(s / n) : 0;
}
/** time-domain RMS (samples in -1..1) */
export function rmsOf(data) {
  if (!data || !data.length) return 0;
  let s = 0;
  for (let i = 0; i < data.length; i++) s += data[i] * data[i];
  return Math.sqrt(s / data.length);
}

/**
 * Automatic gain: remembers both the peak of the last few seconds (fast up, slow down) and the trough (fast down, slow up);
 * output = 0.35 × (x / peak) + 0.65 × (x's position between trough and peak). In heavily compressed songs the movement gets spread out as well.
 */
export class AutoGain {
  constructor(tau = PEAK_TAU, floor = 0.015) { this.tau = tau; this.floor = floor; this.peak = 0; this.valley = 0; this.started = false; }
  push(x, dt) {
    if (!this.started) { this.started = true; this.peak = x; this.valley = x; }
    this.peak = Math.max(x, this.peak * Math.exp(-dt / this.tau));
    this.valley = Math.min(x, this.valley + (this.peak - this.valley) * (1 - Math.exp(-dt / (this.tau * 0.5))));
    const peak = Math.max(this.peak, this.floor);
    const range = Math.max(peak - this.valley, peak * 0.15);
    const pos = Math.max(0, Math.min(1, (x - this.valley) / range));
    return Math.min(1, 0.35 * (x / peak) + 0.65 * pos);
  }
}

/**
 * Accent detection: takes each frame's flux (how much the spectrum rose since the previous frame) and compares it with the recent average; a clear margin above average is an accent.
 * Returns this frame's accent strength (0 = none, 0..1). At least REFRACTORY seconds between two accents
 */
export class OnsetDetector {
  constructor() { this.mean = 0; this.dev = 0; this.since = 1; this.started = false; }
  push(flux, dt) {
    this.since += dt;
    if (!this.started) { this.started = true; this.mean = flux; this.dev = flux * 0.5; return 0; }
    const thr = this.mean + 1.35 * this.dev + 0.002;
    let hit = 0;
    if (flux > thr && this.since >= REFRACTORY) { hit = Math.min(1, (flux - thr) / (this.dev * 3 + 0.01) + 0.35); this.since = 0; }
    const k = 1 - Math.exp(-dt / 0.6);                    // both the average and the variation look at roughly the last 0.6 s
    this.mean += (flux - this.mean) * k;
    this.dev += (Math.abs(flux - this.mean) - this.dev) * k;
    return hit;
  }
}

/** spectral flux (bass-weighted): the sum of the rises since the previous frame, divided by the bin count */
export function spectralFlux(freq, prev, sampleRate) {
  if (!freq || !prev || prev.length !== freq.length) return 0;
  const n = freq.length, bassEnd = Math.ceil((200 / (sampleRate / 2)) * n), top = Math.ceil((8000 / (sampleRate / 2)) * n);
  let s = 0;
  for (let i = 1; i < Math.min(n, top); i++) { const d = freq[i] - prev[i]; if (d > 0) s += d * (i < bassEnd ? 3 : 1); }
  return s / 255 / Math.min(n, top);
}

// ---------------------------------------------------------------- drawing

export class AuroraWave {
  constructor(canvas, glowCanvas = null) {
    this.canvas = canvas; this.g = canvas.getContext("2d");
    this.glow = glowCanvas; this.gg = glowCanvas ? glowCanvas.getContext("2d") : null;
    this.raw = new Float32Array(SUBS);
    this.goal = new Float32Array(LOBES.length).fill(IDLE);   // how tall each lobe should be (updated 15 times a second)
    this.follow = LOBES.map(() => new Follower(IDLE));       // the actual height after smoothing
    this.lv = new Float32Array(LOBES.length).fill(IDLE);
    this.gains = AURORA_BANDS.map((_, c) => new AutoGain(c === 0 ? PEAK_TAU / 2 : PEAK_TAU, 0.04));   // the bass remembers for less time: even a constantly full bass shows the individual hits
    this.onset = new OnsetDetector();
    this.prev = null;
    this.acc = 1;                                         // time since the last sample (seconds)
    this.pos = new Float64Array(AURORA_BANDS.length);       // how far each colour has moved in total (only grows)
    this.bpm = 120; this.run = IDLE_RUN;                  // smoothed BPM, and whether it moves (slows down when paused)
    this.flashGoal = 0; this.flash = 0;                   // brightness of the highlight (0..1)
    this.last = 0;
    this.ys = null;
    this.colorsOf = null;
    DARK.addEventListener("change", () => { this.colorsOf = null; });
  }
  _colors() {
    if (!this.colorsOf) {
      const cs = getComputedStyle(this.canvas), v = (k, d) => cs.getPropertyValue(k).trim() || d;
      this.colorsOf = {
        curves: [v("--aurora-1", "#2f6bff"), v("--aurora-2", "#ff2fd2"), v("--aurora-3", "#2ff2d0")],
        line: v("--aurora-line", "rgba(214,228,255,.95)"), core: v("--aurora-core", "#ffffff"),
      };
    }
    return this.colorsOf;
  }

  /** the three colours and the highlight colour in linear-light RGB (for mixing), computed once */
  _rgb(curves, core) {
    if (!this.rgbOf || this.rgbOf.key !== curves.join() + core) this.rgbOf = { key: curves.join() + core, lin: curves.map(toLinear), core: toLinear(core) };
    return this.rgbOf;
  }

  /** take one sound sample: how tall each lobe should be and whether there is an accent. sdt = time since the last sample */
  _sample(input, sdt) {
    AURORA_BANDS.forEach((band, c) => {
      bandPoints(input.freq, input.sampleRate, band, this.raw);
      let mean = 0, mx = 0;
      for (let p = 0; p < SUBS; p++) { mean += this.raw[p]; mx = Math.max(mx, this.raw[p]); }
      const norm = Math.pow(this.gains[c].push(mean / SUBS, sdt), CONTRAST[c]);   // how big this colour is overall (automatic gain)
      // each lobe = overall size × how loud its sub-band is in this band (divided by the loudest)
      for (let i = 0; i < LOBES.length; i++) {
        if (LOBES[i].c !== c) continue;
        const rel = mx > 1e-4 ? Math.pow(this.raw[LOBES[i].sub] / mx, 1.3) : 0;
        this.goal[i] = Math.max(IDLE, norm * (0.4 + 0.6 * rel));
      }
    });
    if (!this.prev || this.prev.length !== input.freq.length) this.prev = new Uint8Array(input.freq.length);
    const hit = this.onset.push(spectralFlux(input.freq, this.prev, input.sampleRate), sdt);
    this.prev.set(input.freq);
    if (hit > this.flashGoal) this.flashGoal = hit;
  }

  _update(input, dt) {
    this.acc += dt;
    if (input && input.freq) {
      if (this.acc >= 1 / SAMPLE_HZ) { this._sample(input, Math.min(0.25, this.acc)); this.acc = 0; }
    } else this.goal.fill(IDLE);
    for (let i = 0; i < LOBES.length; i++) this.lv[i] = this.follow[i].push(this.goal[i], dt);
    this.flashGoal *= Math.exp(-dt / FLASH_DECAY);
    this.flash += (this.flashGoal - this.flash) * (1 - Math.exp(-dt / (this.flashGoal > this.flash ? 0.03 : 0.06)));   // lighting up glides too, rather than jumping
    // moving right: speed follows the BPM, a little faster on drum hits; a BPM change (song change, turning the tempo knob) glides over
    const playing = !!(input && input.freq), bpm = input && input.bpm > 0 ? input.bpm : 120;
    this.bpm += (bpm - this.bpm) * (1 - Math.exp(-dt / 0.4));
    this.run += ((playing ? 1 : IDLE_RUN) - this.run) * (1 - Math.exp(-dt / 0.5));
    // beat position known: surge and ease with the beats (not sped up by "heard accents", which may not fall on the beat); unknown: still slightly faster on accents
    const onGrid = playing && input.beat != null;
    this.pulse = onGrid ? Math.exp(-5 * input.beat) : 0;                    // this beat's remaining push (1 just as the beat arrives): the whole wave swells with it
    for (let c = 0; c < this.pos.length; c++) {
      const v = onGrid ? waveSpeed(this.bpm, c, 0) * beatSurge(input.beat) : waveSpeed(this.bpm, c, this.flash);
      this.pos[c] = (this.pos[c] + v * this.run * dt) % (2 * REACH);
    }
  }

  /** draw ys (one half-height every STEP pixels) as a vertically mirrored shape: quadratic curves through the midpoints between neighbouring points, no corners */
  _fillMirror(g, ys, n, w, mid) {
    const X = (i) => Math.min(w, i * STEP);
    g.beginPath();
    for (const sign of [-1, 1]) {
      g.moveTo(0, mid + sign * ys[0]);
      for (let i = 1; i < n; i++) g.quadraticCurveTo(X(i - 1), mid + sign * ys[i - 1], (X(i - 1) + X(i)) / 2, mid + sign * (ys[i - 1] + ys[i]) / 2);
      g.lineTo(w, mid + sign * ys[n - 1]); g.lineTo(w, mid); g.lineTo(0, mid);
      g.closePath();
    }
    g.fill();
  }

  frame(t, input, { top = 0 } = {}) {
    const c = this.canvas, g = this.g, w = c.clientWidth, h = c.clientHeight;
    const dt = this.last ? Math.min(0.1, Math.max(0.001, t - this.last)) : 0.016;
    this.last = t;
    this._update(input, dt);
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    if (w < 40 || h < 20) return;
    const { curves, line, core } = this._colors();
    const area = Math.max(10, h - top), mid = top + area / 2, hwAll = w / 2;
    const half = Math.min(area / 2 * 0.94, w * 0.16);                      // no taller than 16% of the width: the lobes are horizontal lenses, not upright petals
    const f = this.flash, kick = 1 + 0.25 * f + 0.16 * (this.pulse || 0);  // accent, every beat: all lobes swell together
    const n = Math.ceil(w / STEP) + 1;
    if (!this.ys || this.ys.length !== n) { this.ys = new Float32Array(n); this.cy = curves.map(() => new Float32Array(n)); this.outline = new Float32Array(n); }
    const ys = this.ys, outline = this.outline;

    // 1. Compute the contours: one per colour (the lobes of a colour summed).
    //    The silhouette of the whole wave is one streamline: the three contours are not combined as "take the tallest" (that would make a sharp corner where two cross),
    //    but with a power of 1.6 (between max and sum: crossings bulge, troughs fill in), then smoothed twice; the silhouette has no corners and never pinches down to the centre line
    const lensOn = f > 0.02;
    ys.fill(0);
    if (lensOn) {                                                          // accent highlight: a lens swelling in the middle
      const cu = 0.06 * Math.sin(t * 0.33), cw = 0.13 + 0.13 * f;
      const a = Math.max(0, Math.floor(((cu - cw + 1) * hwAll) / STEP)), b = Math.min(n - 1, Math.ceil(((cu + cw + 1) * hwAll) / STEP));
      for (let k = a; k <= b; k++) ys[k] = half * 0.62 * f * lobeY(Math.min(w, k * STEP) / hwAll - 1, cu, cw);
    }
    for (let col = 0; col < curves.length; col++) {
      const cy = this.cy[col];
      cy.fill(0);
      for (let i = 0; i < LOBES.length; i++) {
        const lobe = LOBES[i];
        if (lobe.c !== col) continue;
        const at = lobeAt(lobe, this.pos[col]);
        const hh = lobe.h * this.lv[i] * at.env * kick;
        if (hh < 0.004) continue;
        const a = Math.max(0, Math.floor(((at.x - at.w + 1) * hwAll) / STEP)), b = Math.min(n - 1, Math.ceil(((at.x + at.w + 1) * hwAll) / STEP));
        for (let k = a; k <= b; k++) cy[k] += hh * lobeY(Math.min(w, k * STEP) / hwAll - 1, at.x, at.w);
      }
      for (let k = 0; k < n; k++) cy[k] = softClip(cy[k]);                 // 0..1
    }
    for (let k = 0; k < n; k++) {
      const u = Math.min(w, k * STEP) / hwAll - 1, u2 = u * u;
      let sum = Math.pow(ys[k] / half, UNION);
      for (let col = 0; col < curves.length; col++) sum += Math.pow(this.cy[col][k], UNION);
      outline[k] = half * softClip(Math.pow(sum, 1 / UNION)) * (1 - u2 * u2 * u2);   // closes to 0 at the screen edges, so the screen never cuts it off
    }
    // no thin waists between lobes: each position is at least a fraction of "the average height around here" (around here = 14% of the screen width either side), then smoothed;
    // the silhouette is one undulating streamline, not a row of separate lobes
    fillWaist(outline, n, Math.max(2, Math.round(n * 0.14)), WAIST, this);
    smooth(outline, n, this);

    // 2. Colour: one left-to-right gradient; the colour at each position = the three colours mixed by how tall each is there (mixed in linear light, so it does not turn grey or muddy).
    //    Not additive blending: that turns overlaps white with hard edges between colours. This way colours shift gradually along the shape
    const rgb = this._rgb(curves, core);
    const lg2 = g.createLinearGradient(0, 0, w, 0);
    const stops = Math.min(40, n - 1);
    for (let sIdx = 0; sIdx <= stops; sIdx++) {
      const k = Math.round((sIdx / stops) * (n - 1));
      let r = 0, gr = 0, bl = 0, tot = 0;
      for (let col = 0; col < curves.length; col++) {
        const wt = Math.pow(this.cy[col][k], 2.2) + 0.002;                 // the taller colour dominates, the shorter only adds a touch
        r += wt * rgb.lin[col][0]; gr += wt * rgb.lin[col][1]; bl += wt * rgb.lin[col][2]; tot += wt;
      }
      r /= tot; gr /= tot; bl /= tot;
      const white = lensOn ? Math.min(0.85, (ys[k] / half) * 1.6) : 0;     // highlight: towards white
      r += (rgb.core[0] - r) * white; gr += (rgb.core[1] - gr) * white; bl += (rgb.core[2] - bl) * white;
      lg2.addColorStop(sIdx / stops, `rgb(${toSrgb(r)}, ${toSrgb(gr)}, ${toSrgb(bl)})`);
    }
    g.globalCompositeOperation = "source-over";
    g.fillStyle = lg2;
    this._fillMirror(g, outline, n, w, mid);
    // vertical gradient: most solid at the centre line, a little fainter towards top and bottom
    g.globalCompositeOperation = "destination-in";
    const fade = g.createLinearGradient(0, mid - half, 0, mid + half);
    fade.addColorStop(0, `rgba(0,0,0,${EDGE_ALPHA})`); fade.addColorStop(0.5, "rgba(0,0,0,1)"); fade.addColorStop(1, `rgba(0,0,0,${EDGE_ALPHA})`);
    g.fillStyle = fade;
    g.fillRect(0, mid - half - 2, w, half * 2 + 4);
    // a bright core along the middle (only inside the wave): like a slab of glass with thickness, brightest near the centre line
    g.globalCompositeOperation = "source-atop";
    const shine = g.createLinearGradient(0, mid - half * 0.55, 0, mid + half * 0.55);
    shine.addColorStop(0, withAlpha(core, 0)); shine.addColorStop(0.5, withAlpha(core, Math.min(0.7, 0.16 + 0.5 * f))); shine.addColorStop(1, withAlpha(core, 0));
    g.fillStyle = shine;
    g.fillRect(0, mid - half * 0.55, w, half * 1.1);
    // the thin line running across: a little thicker in the middle, tapering to points at both ends
    g.globalCompositeOperation = "source-over";
    const lg = g.createLinearGradient(0, 0, w, 0);
    lg.addColorStop(0, "rgba(255,255,255,0)"); lg.addColorStop(0.12, line); lg.addColorStop(0.88, line); lg.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = lg;
    g.beginPath();
    g.moveTo(0, mid); g.quadraticCurveTo(hwAll, mid - 1.4 - f, w, mid); g.quadraticCurveTo(hwAll, mid + 1.4 + f, 0, mid);
    g.fill();

    // glow layer: a half-resolution copy that CSS blurs (see #specGlow in styles/layout.css)
    if (this.gg) {
      const gw = Math.max(1, Math.round(w / 2)), gh = Math.max(1, Math.round(h / 2));
      if (this.glow.width !== gw || this.glow.height !== gh) { this.glow.width = gw; this.glow.height = gh; }
      this.gg.clearRect(0, 0, gw, gh);
      this.gg.drawImage(c, 0, 0, gw, gh);
    }
  }
}

/** "#rrggbb" → linear-light [r, g, b] (0..1); white if unrecognised */
export function toLinear(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex).trim());
  const v = m ? parseInt(m[1], 16) : 0xffffff;
  return [v >> 16, (v >> 8) & 255, v & 255].map((c) => { const x = c / 255; return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); });
}
/** linear light 0..1 → sRGB 0..255 */
export function toSrgb(x) {
  x = Math.max(0, Math.min(1, x));
  return Math.round(255 * (x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055));
}
/**
 * Fill in waists that are too thin: each position is at least k × the average height nearby (r points either side); combined with a power of 3 rather than a hard max, so the joins are round.
 * Both ends (the screen edges) close to 0 anyway, the average drops with them, and they are not propped up. In place
 */
export function fillWaist(a, n, r, k, scratch = {}) {
  if (!scratch._pre || scratch._pre.length !== n + 1) scratch._pre = new Float32Array(n + 1);
  const pre = scratch._pre;
  pre[0] = 0;
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + a[i];
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - r), hi = Math.min(n - 1, i + r);
    const edge = Math.min(1, Math.min(i, n - 1 - i) / r);                 // near both ends: fill less, so the ends stay pointed
    const floor = k * edge * ((pre[hi + 1] - pre[lo]) / (2 * r + 1));
    a[i] = Math.cbrt(a[i] * a[i] * a[i] + floor * floor * floor);
  }
  return a;
}

/** smooth a contour twice ([1 2 3 2 1] / 9), in place; no corners where two curves meet */
export function smooth(a, n, scratch = {}) {
  if (!scratch._sm || scratch._sm.length !== n) scratch._sm = new Float32Array(n);
  const t = scratch._sm, at = (x, i) => x[i < 0 ? 0 : i >= n ? n - 1 : i];
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < n; i++) t[i] = (at(a, i - 2) + 2 * at(a, i - 1) + 3 * a[i] + 2 * at(a, i + 1) + at(a, i + 2)) / 9;
    a.set(t.subarray(0, n));
  }
  return a;
}

/** "#rrggbb" + alpha → rgba(); anything else returned as is */
export function withAlpha(hex, a) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) return hex;
  const v = parseInt(m[1], 16);
  return `rgba(${v >> 16}, ${(v >> 8) & 255}, ${v & 255}, ${a})`;
}
