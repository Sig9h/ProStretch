// glow.js — the flowing wave (WebGL): a glowing sine band with rainbow "dispersion" edges.
//
// The fragment shader is adapted from the wave demo in aaaa-zhen's glsl-playground (https://github.com/aaaa-zhen/glsl-playground, MIT; see THIRD_PARTY_NOTICES.md).
// aaaa-zhen presents that demo as a recreation of an animation in Apple's iOS, restored from its compiled shader; the MIT grant can only cover aaaa-zhen's own work.
// Taken from the demo: hue() (its spectral4()), the main wave and its four phase-shifted copies under a cos² envelope, each copy's line and band-fill light,
// the normalisation by total colour, the extra line on the main wave, the 1.5 contrast curve, the Gaussian and edge fades, and which band drives what
// (lows → the wave's height and brightness, mids and highs → how far the dispersion spreads; the demo animates those bands with made-up levels).
// Ours: the stage geometry, the second ripple, the light-mode palette and alpha, and measuring all of it from the playing audio (below).
//
// How it works:
//   · a main wave y0 = A·env(x)·sin(k·x + φ), env closing both ends to 0;
//   · plus 4 "dispersion" copies: the same wave, each with a slightly offset phase (from −AB to +AB), each in one spectral colour (red, yellow, green, cyan);
//   · each copy contributes two kinds of light: a thin bright line along itself (brightness ∝ 1 / distance from the curve), and a fill over the area between it and the main wave
//     (brightest between the two curves, fading as 1 / distance outside). The four colours are summed and normalised by total colour:
//     where all four overlap it is white (the bright core near the crests), where they spread apart their own colours show (the rainbow edge);
//   · the main wave adds a white bright line of its own; finally a little contrast curve, a Gaussian fade left and right, and a fade near the top and bottom edges.
//   How far the dispersion spreads (AB) sets the width of the rainbow edge, so letting it follow the sound brings the picture "to life".
//
// Following the sound and the beat (the measuring is ours; which band drives the height, brightness and dispersion follows the demo; the second ripple and the bands that drive it are ours): what is "being played right now" leads, and the beat is only rhythm laid on top:
//   first measure how loud it is overall right now (absolute loudness, no automatic gain): before a song gets loud the wave is flat, never pumping to the BPM on its own;
//   bass → how tall and bright the wave is; mids and highs → how far the dispersion spreads and how visible the second, smaller ripple is (these two rise more slowly, so a sudden hand clap does not break the wave up);
//   every quantity "rises fast and falls slowly" (bass rises in 35 ms, falls in 0.4 s), so it looks like swells flowing past rather than jumps;
//   the wave's forward speed follows the BPM with a surge at the start of each beat; every beat the whole wave swells, and the first beat of a bar pushes the dispersion open;
//   all these amounts are multiplied by "how loud it is now", so quiet passages simply flow slowly.
//   How "energetic" the song is overall (input.drive, measured during analysis) sets the baseline: piano pieces just flow slowly, electronic music rises and falls hard.
//   Paused / no song: shrinks to a very thin, slowly drifting bright line.
//
// Performance: the whole picture is one full-screen triangle + one fragment shader (4 loop iterations per pixel, no textures, no extra passes).
//   The canvas's pixel count is kept within RENDER_SCALE × its CSS size (glowing things are soft anyway and need no 3× screen resolution);
//   only the area where the wave is gets computed (gl.scissor: 1.6 stage half-widths either side of the centre, that is 0.6 beyond the stage on each side, and up to the stage edges top and bottom; everything outside computes to 0, saving most pixels when the column is wide on computers);
//   once paused and flattened it drops to 12 frames a second; nothing is drawn in the background. If WebGL cannot start (very old devices) it returns ok = false and the caller uses the 2D version.
import { DARK } from "../platform/theme.js";
import { AURORA_BANDS, SUBS, SAMPLE_HZ, bandPoints, AutoGain, Follower, beatSurge } from "./aurora.js";

const VERT = "attribute vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }";
const FRAG = `
precision highp float;
uniform vec2 uRes;        // canvas size in pixels
uniform float uMidY;      // where the wave's centre line is (pixels, counted from the bottom)
uniform float uUnit;      // the wave's "half-height" in pixels: amplitude and line thickness are measured in it
uniform float uHalfW;     // the wave's half-width in pixels (where both ends close to 0)
uniform float uPhase;     // how far the wave has travelled (radians)
uniform float uAmp;       // wave height (fraction of the available half-height)
uniform float uSpread;    // dispersion: how far the copies' phases are offset (radians)
uniform float uGlow;      // brightness
uniform float uRipple;    // the second, smaller ripple
uniform float uLight;     // 1 = light mode
uniform vec3 uCore;       // light mode: colour of the bright core
uniform vec3 uPal0, uPal1, uPal2, uPal3;   // light mode: colour of each of the four dispersion copies
uniform vec3 uDark0, uDark1, uDark2, uDark3;   // dark mode: the four dispersion copies (by default the rainbow red, yellow, green, cyan, the same as hue() gives)
const float PI = 3.14159265;

vec3 hue(float s) {       // 0..3 → red, yellow, green, cyan
  return clamp(vec3(abs(s - 3.0) - 1.0, 2.0 - abs(s - 2.0), 2.0 - abs(s - 4.0)), 0.0, 1.0);
}
vec3 pal(int i) { if (i == 0) return uPal0; if (i == 1) return uPal1; if (i == 2) return uPal2; return uPal3; }
vec3 dpal(int i) { if (i == 0) return uDark0; if (i == 1) return uDark1; if (i == 2) return uDark2; return uDark3; }
float shape(float x, float ph, float amp, float env) {
  return amp * env * (sin(x + ph) + uRipple * sin(x * 1.55 - ph * 0.6 + 1.3));
}
void main() {
  // The wave is drawn inside a "stage": 2·uHalfW wide, 2·uUnit tall, centred. Its size is computed outside, from the canvas (width capped, height following the width),
  // so however large the canvas (the tall, wide column on computers) the wave does not swell into one big blob; the number of swells follows the stage width, not its height.
  vec2 q = vec2(gl_FragCoord.x - 0.5 * uRes.x, gl_FragCoord.y - uMidY) / uUnit;   // y: -1..1 (the stage's top and bottom edges)
  float xn = (gl_FragCoord.x - 0.5 * uRes.x) / uHalfW;    // -1..1 (the stage's left and right edges)
  float x = xn * 3.5;                                     // a little more than one swell across the stage: few and large, not choppy
  float e = cos(0.5 * PI * min(abs(0.92 * xn), 1.0)); e *= e;

  float y0 = shape(x, uPhase, uAmp, e);
  float soft = 0.028, thick = 0.03, fillW = 0.085;
  vec3 num = vec3(0.0), den = vec3(0.0), lnum = vec3(0.0);
  float lw = 0.0;
  for (int i = 0; i < 4; i++) {
    float s = float(i);
    vec3 c = uLight > 0.5 ? hue(s) : dpal(i);       // in light mode this copy only measures the shape (alpha, where the core is); its colour comes from pal()
    den += c;
    float ys = shape(x, uPhase + mix(-uSpread, uSpread, s / 3.0), uAmp * 1.12, e);
    float d = abs(q.y - ys);
    float line = uGlow / (sqrt(d * d + soft * soft) + thick);
    float lo = min(y0, ys), hi = max(y0, ys);
    float gap = max(0.0, max(q.y - hi, lo - q.y));
    float fill = 2.6 * uGlow / (gap + fillW);
    num += c * (line + fill);
    lnum += pal(i) * (line + fill); lw += line + fill;      // light mode: the same amounts, in the palette's colours
  }
  vec3 col = num / den;
  float d0 = abs(q.y - y0);
  col += 0.55 * uGlow / (sqrt(d0 * d0 + soft * soft) + thick);
  col = pow(max(col, 0.0), vec3(1.5));
  // Written as 1 − smoothstep(lo, hi, …) and gx·gx rather than smoothstep(1.0, 0.62, …) and pow(…, 2.0), which give the same numbers where they are defined:
  // GLSL leaves smoothstep undefined when its first edge is the larger one, and pow undefined for a negative base (xn is negative on the left half)
  float edge = 1.0 - smoothstep(0.62, 1.0, abs(q.y));     // fade out near the top and bottom edges
  float gx = xn * 1.7;
  col *= edge * exp(-gx * gx);

  float a = clamp(max(col.r, max(col.g, col.b)), 0.0, 1.0);
  vec3 rgb = min(col, vec3(1.0));
  if (uLight > 0.5) {
    // Adding light is invisible on a light background, so colour is laid over it with brightness as alpha. Not the rainbow (pure red, yellow, green and cyan are garish and clash on a light background)
    // but the palette (uPal0..3, neighbouring colours of one family): each point mixes the four copies by how bright each is; the core where several overlap (white in dark mode) becomes the deep main colour
    vec3 pure = col / max(max(col.r, max(col.g, col.b)), 1e-4);
    float white = min(pure.r, min(pure.g, pure.b));
    a = clamp((a - 0.07) * 1.25, 0.0, 1.0);                 // the faint outer halo is a grey haze on a light background: cut it off
    vec3 tint = lnum / max(lw, 1e-5);
    rgb = mix(tint, uCore, smoothstep(0.35, 1.0, white)) * a;
    rgb = min(rgb, vec3(a));
  }
  gl_FragColor = vec4(rgb, a);                             // premultiplied alpha
}`;

const PER_BEAT = 1.7;                     // how far the wave moves per beat, in radians (speed follows the BPM: about 3.6 radians a second at 128 BPM)
const IDLE_SPEED = 0.6;                   // radians of drift per second when paused
const MAX_WIDTH = 560;                    // the widest the wave is drawn (CSS pixels): the column is wide on computers and tablets, and filling it would be too large
const WIDE_PART = 0.75;                   // on screens wider than a phone the wave takes only this fraction of the width (phones still fill it)
const PHONE_WIDTH = 400;
const LOUD_FLOOR = -48, LOUD_FULL = -18;  // dB: output RMS between these two numbers spans the range "no sound" … "fully loud"
// Sections: how many dB below the song's loudest sections counts as "a quiet section". Looking only at absolute loudness (−18 dB counts as fully loud), with an automatic gain on the bass remembering only 3 s,
// right after a climax a bridge 20 dB quieter would be blown back up to "full" within seconds, and the wave would rise and fall just as hard.
// So overall loudness is multiplied by "how loud this section is": reaching 0 at SECTION_RANGE dB below the loudest sections. The loudest sections start from the song's loudness measured during analysis (so a quiet intro
// is not taken for the loudest), then follow what is actually heard upwards, falling at most 6 dB every 30 s; reset on song change
const SECTION_RANGE = 24, SECTION_FALL = 6 / 30;
const ASPECT = 0.24;                      // the wave's half-height is at most this fraction of its width
// small phones (html.small-phone, see core.js): the wave area is short there, and a full-width wave reads as a long thin line, so the wave takes only this fraction of the width
const SMALL_PHONE_PART = 0.78;
const RENDER_SCALE = 1.5;                 // canvas pixels = CSS size × this number (not more than the screen's ratio)
// only draw near the wave: up to this many times the stage half-width left and right (here exp(−(1.7·1.6)²) ≈ 0.0006; even multiplied onto the brightest core it is below 1/255)
const SCISSOR_HALF = 1.6;
/**
 * How the motion follows the sound (adjustable on the colour panel ?colors=1, see setMotion). All non-linear:
 *   gain     overall amplitude
 *   expand   how far section dynamics are spread: base wave height = small + large × loudness^expand (1 = linear; larger makes quiet sections smaller and climaxes bigger)
 *   punch    how big an onset (drum hit, snare, a key struck) punches
 *   onsetDb  how many dB of sudden rise count as "a hit": strength = 1 − e^(−rise / onsetDb) (small rises barely move, large ones saturate gradually)
 *   spread   how far the dispersion spreads (soft saturation, never pinned at the limit)
 * Times (seconds, all time constants: covering 63% of the gap). Impacts have two characters, and other songs blend between them by energy:
 *   attack / release            how fast impacts rise and decay for energetic songs (electronic, DnB): like a punch
 *   attackCalm / releaseCalm    for quiet songs (classical, piano): like breathing, swelling and slowly ebbing
 *   (the hit on the beat grid and the bar start scale by the same ratio)
 *   followAttack / followRelease  how fast the base wave height follows overall loudness (the three bands scale by the same ratio)
 * With linear motion scaled overall by "energy": a classical piece's wave would be only about a fifth of full height and barely move; the bass after automatic gain would sit above 0.9 all the time, smoothing away drum hits;
 * and the dispersion would stay pinned at its limit in electronic music and DnB (measured in an offline simulation)
 */
// the defaults were tuned by eye on the colour panel (a little more amplitude than the simulation's starting point, dynamics spread further, more dispersion; impacts rising a bit more gently with a very long decay,
// so drum hit after drum hit builds into a surge that rises and slowly ebbs, rather than jumping hit by hit)
export const MOTION = { gain: 1.2, expand: 2.5, punch: 1, onsetDb: 3, spread: 1.35,
  attack: 0.0815, release: 1.7707, attackCalm: 0.0761, releaseCalm: 2.3611, followAttack: 0.05, followRelease: 0.55 };
// The time reference (the simulation's starting point): the hit on the beat grid, the bar start and the rise / fall of the three bands scale proportionally by "current time ÷ reference".
// The reference does not follow the defaults, so what the user sees on the panel is exactly what it looks like once fixed in code
const HIT_REF = { attack: 0.02, release: 0.16, attackCalm: 0.08, releaseCalm: 0.35 }, FOLLOW_REF = { followAttack: 0.05, followRelease: 0.55 };
const BAND_TIMES = [[0.035, 0.42], [0.11, 0.5], [0.13, 0.5]];     // rise / fall of the three bands (seconds), scaled proportionally with followAttack / followRelease
/** impact rise / fall times: snap = 0 the classical kind … 1 the electronic kind, linear in between */
const hitTimes = (M, snap) => [M.attackCalm + (M.attack - M.attackCalm) * snap, M.releaseCalm + (M.release - M.releaseCalm) * snap];
/** soft ceiling: unchanged below k, then approaching cap gradually (never clipped flat) */
const soft = (x, k, cap) => (x <= k ? x : k + (cap - k) * (1 - Math.exp(-(x - k) / (cap - k))));
// The light-mode palette (one colour for each of the four dispersion copies + the overlapping core). Light mode cannot use dark mode's rainbow (red, yellow, green, cyan) as is:
// on a light background it is loud and clashing (big orange-red patches next to deep blue). The default (tuned) was chosen by eye on the colour panel (?colors=1): a family of teal and sky blue,
// with a bright teal core
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
export const DARK_PALETTE = { pal: [[255, 0, 0], [255, 255, 0], [0, 255, 0], [0, 255, 255]] };      // dark mode: rainbow (red, yellow, green, cyan), white where they overlap
export const LIGHT_PALETTES = {
  tuned: { pal: ["#07b7d4", "#04bad2", "#56e9ff", "#2a6498"].map(hex), core: hex("#22f6ff") },
};

export class GlowWave {
  constructor(canvas) {
    this.canvas = canvas;
    this.ok = false;
    this.phase = 0; this.last = 0; this.lastDraw = 0; this.acc = 0;
    this.raw = new Float32Array(SUBS);
    this.gains = AURORA_BANDS.map(() => new AutoGain());
    // lows, mids, highs (0..1): rise fast, fall slowly. Mids and highs rise more slowly, so sudden hand claps and cymbals are smoothed out and do not break up the flow
    this.bands = BAND_TIMES.map(([up, down]) => new Follower(0, up, down));
    this.goal = [0, 0, 0];
    this.loud = new Follower(0, MOTION.followAttack, MOTION.followRelease);      // how loud it is overall right now (0..1): every other quantity is multiplied by it
    this.dbS = -60; this.refDb = -60;             // smoothed loudness (dB), the song's loudest section (dB)
    this.kick = 0; this.kickV = 0; this.bar = 0; this.lastBeat = null; this.level = 0; this.bpm = 120;
    this.drive = 1;                               // the motion amplitude from the song's "energy" (0.4 … 1.25, blending gradually on song change)
    this.motion = { ...MOTION };
    this.dbFast = null; this.bassFast = null; this.pulse = 0; this.pulseV = 0;     // onsets: fast averages of overall / low-band loudness, the impact (peak-held then decaying), the smoothed impact
    this.light = null;
    this.setLightPalette(LIGHT_PALETTES.tuned);
    this.setDarkPalette(DARK_PALETTE);
    try { this._init(); } catch (err) { console.warn("glow wave:", err); this.ok = false; }
    DARK.addEventListener("change", () => { this.light = null; });
  }
  _init() {
    const c = this.canvas;
    const gl = (this.gl = c.getContext("webgl", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: "low-power" }));
    if (!gl) return;
    c.addEventListener("webglcontextlost", (e) => { e.preventDefault(); this.ok = false; });
    c.addEventListener("webglcontextrestored", () => { try { this._build(); } catch { this.ok = false; } });
    this._build();
  }
  _build() {
    const gl = this.gl;
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || "shader"); return s; };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || "link");
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);   // one triangle covering the whole screen
    const loc = gl.getAttribLocation(prog, "p");
    gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.u = {};
    for (const k of ["uRes", "uMidY", "uUnit", "uHalfW", "uPhase", "uAmp", "uSpread", "uGlow", "uRipple", "uLight", "uCore", "uPal0", "uPal1", "uPal2", "uPal3", "uDark0", "uDark1", "uDark2", "uDark3"]) this.u[k] = gl.getUniformLocation(prog, k);
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
    gl.clearColor(0, 0, 0, 0);
    this.ok = true;
  }
  _theme() {
    if (this.light != null) return;
    this.light = !DARK.matches;
  }
  /** the light-mode palette: { pal: four [r, g, b] (0..255), core: [r, g, b] } (see LIGHT_PALETTES) */
  setLightPalette({ pal, core }) {
    this.pal = pal.map((c) => c.map((v) => v / 255));
    this.core = core.map((v) => v / 255);
  }
  /** the dark-mode palette: { pal: four [r, g, b] (0..255) } (see DARK_PALETTE) */
  setDarkPalette({ pal }) { this.dpal = pal.map((c) => c.map((v) => v / 255)); }
  /** change motion parameters (see MOTION; only the ones given) */
  setMotion(m) {
    const next = { ...this.motion, ...m };
    for (const k of ["attack", "release", "attackCalm", "releaseCalm", "followAttack", "followRelease"]) next[k] = Math.max(0.002, +next[k] || MOTION[k]);
    this.motion = next;
    this.loud.up = next.followAttack; this.loud.down = next.followRelease;
    const ru = next.followAttack / FOLLOW_REF.followAttack, rd = next.followRelease / FOLLOW_REF.followRelease;
    this.bands.forEach((f, i) => { f.up = BAND_TIMES[i][0] * ru; f.down = BAND_TIMES[i][1] * rd; });
  }
  /** song changed: the section reference (this song's loudest section) starts over */
  resetSection() { this.dbS = -60; this.refDb = -60; }
  /** take one sound sample: how loud each of the three bands is (0..1 after automatic gain), and whether there is an accent */
  _sample(input, sdt) {
    AURORA_BANDS.forEach((band, c) => {
      bandPoints(input.freq, input.sampleRate, band, this.raw);
      let mean = 0;
      for (let p = 0; p < SUBS; p++) mean += this.raw[p];
      this.goal[c] = this.gains[c].push(mean / SUBS, sdt);
    });
  }
  /**
   * Draw a frame. t = seconds; input (null when paused) = { freq, sampleRate (the byte spectrum), rms, bass (output loudness overall and of the low band, see rmsOf / bassRmsOf in aurora.js),
   * bpm, beat (how far into the beat, null if unknown), beatIndex, accent (the first beat of a bar), drive (the song's energy), loudRef (dB: the song's loudness measured during analysis) };
   * top = the height reserved above for text (CSS pixels)
   */
  frame(t, input, { top = 0 } = {}) {
    if (!this.ok) return;
    const dt = this.last ? Math.min(0.1, Math.max(0.001, t - this.last)) : 0.016;
    this.last = t;
    const playing = !!(input && input.freq);
    // ---- sound → three bands, accents
    this.acc += dt;
    if (playing) { if (this.acc >= 1 / SAMPLE_HZ) { this._sample(input, Math.min(0.25, this.acc)); this.acc = 0; } }
    else this.goal[0] = this.goal[1] = this.goal[2] = 0;
    // how loud it is now: output RMS in decibels, below −48 dB counts as silent, above −18 dB as fully loud
    const db = playing ? 20 * Math.log10((input.rms || 0) + 1e-6) : -120;
    const abs = Math.max(0, Math.min(1, (db - LOUD_FLOOR) / (LOUD_FULL - LOUD_FLOOR)));
    let rel = 1;
    if (playing) {
      this.dbS += (Math.max(-80, db) - this.dbS) * (1 - Math.exp(-dt / 0.4));
      this.refDb = Math.max(this.dbS, this.refDb - dt * SECTION_FALL, Number.isFinite(input.loudRef) ? input.loudRef : -Infinity);
      rel = Math.max(0, Math.min(1, (this.dbS - (this.refDb - SECTION_RANGE)) / SECTION_RANGE));
    }
    const E = this.loud.push(Math.min(abs, rel), dt);
    // the song's baseline: piano pieces and ambient music (low energy) move little and flow slowly; drum-heavy electronic music moves a lot. Blends over a second or so on song change
    this.drive += ((playing && input.drive > 0 ? input.drive : 1) - this.drive) * (1 - Math.exp(-dt / 0.8));
    const D = this.drive;
    const [low, mid, high] = this.bands.map((f, i) => f.push(this.goal[i], dt) * E);
    this.level += ((playing ? 1 : 0) - this.level) * (1 - Math.exp(-dt / 0.35));          // glide between playing and stopped
    // ---- beats: a swell on every beat, one more on the first beat of a bar; how big depends on how loud it actually is right now and how much bass there is (no swell where it is silent)
    const beat = playing && input.beat != null ? input.beat : null;
    if (beat != null && input.beatIndex != null && input.beatIndex !== this.lastBeat) {
      this.lastBeat = input.beatIndex;
      this.kick = Math.max(this.kick, Math.min(1, D) * E * (0.3 + 0.5 * this.goal[0]));
      if (input.accent) this.bar = Math.max(this.bar, Math.min(1, D) * E);
    }
    const M = this.motion;
    const snap = Math.max(0, Math.min(1, (D - 0.4) / 0.85));                              // 0 = the classical / piano kind, 1 = the electronic / DnB kind
    const [hitUp, hitDown] = hitTimes(M, snap), [up0, down0] = hitTimes(HIT_REF, snap);        // the current impact rise / fall; the reference ones (beats scale by the same ratio)
    this.kick *= Math.exp(-dt / (0.32 * hitDown / down0)); this.bar *= Math.exp(-dt / (0.45 * hitDown / down0));     // falls slowly
    this.kickV += (this.kick - this.kickV) * (1 - Math.exp(-dt / (0.03 * hitUp / up0)));                   // rises fast, but not in a single frame
    const kick = this.kickV;
    // ---- onsets: how far loudness (dB, every frame) jumps above its average over the last 0.12 s; drum hits, snares and struck keys all count, not only beats on the grid
    //      (DnB breakbeats and struck piano keys mostly fall off the grid's whole beats). Strength saturates non-linearly with the rise; how fast it rises and falls depends on the song's character (MOTION's times)
    if (playing) {
      // two paths: overall loudness (accents of keys, snares, voices) and the low band (kicks: in a full mix the overall level rises only 2–3 dB while the low band rises 6 to over 10 dB, so its threshold is half again as high)
      const bdb = 20 * Math.log10((input.bass || 0) + 1e-6);
      if (this.dbFast == null) { this.dbFast = db; this.bassFast = bdb; }
      const rise = Math.max(0, db - this.dbFast), brise = Math.max(0, bdb - this.bassFast);
      this.dbFast += (db - this.dbFast) * (1 - Math.exp(-dt / 0.12));
      this.bassFast += (bdb - this.bassFast) * (1 - Math.exp(-dt / 0.12));
      const on = Math.max(1 - Math.exp(-rise / Math.max(0.5, M.onsetDb)), input.bass != null ? 1 - Math.exp(-brise / Math.max(0.5, M.onsetDb * 1.5)) : 0);
      this.pulse = Math.max(this.pulse, on * Math.min(1, 0.4 + E));
    }
    this.pulse *= Math.exp(-dt / hitDown);
    this.pulseV += (this.pulse - this.pulseV) * (1 - Math.exp(-dt / hitUp));              // energetic songs rise fast, classical ones swell
    const hit = Math.max(this.pulseV, 0.7 * kick);
    // ---- moving forward: follows the BPM; when loud there is a surge at the start of the beat, when quiet it just flows slowly and evenly
    const bpm = playing && input.bpm > 0 ? Math.min(220, Math.max(50, input.bpm)) : 120;
    this.bpm += (bpm - this.bpm) * (1 - Math.exp(-dt / 0.4));
    const speed = PER_BEAT * (this.bpm / 60) * (0.55 + 0.45 * E) * (0.7 + 0.3 * D) * (beat != null ? 1 + (beatSurge(beat) - 1) * E * Math.min(1, D) : 1 + 0.5 * kick);
    this.phase = (this.phase + (IDLE_SPEED + (speed - IDLE_SPEED) * this.level) * dt) % (Math.PI * 40);

    // paused and flattened: 12 frames a second is enough
    if (!playing && this.level < 0.02 && t - this.lastDraw < 1 / 12) return;
    this.lastDraw = t;

    const c = this.canvas, gl = this.gl, w = c.clientWidth, h = c.clientHeight;
    if (w < 40 || h < 20) return;
    const scale = Math.min(RENDER_SCALE, window.devicePixelRatio || 1);
    const W = Math.round(w * scale), H = Math.round(h * scale);
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    gl.viewport(0, 0, W, H);
    this._theme();
    const L = this.level;
    gl.uniform2f(this.u.uRes, W, H);
    // stage: centred below the area reserved for text; width at most MAX_WIDTH (narrower on small phones, see SMALL_PHONE_PART), half-height at most ASPECT × the width (and at most half the available height)
    const avail = Math.max(20, h - Math.min(0.6 * h, top)), stage = Math.min(w, Math.max(PHONE_WIDTH, Math.min(MAX_WIDTH, WIDE_PART * w)), document.documentElement.classList.contains("small-phone") ? SMALL_PHONE_PART * w : Infinity);
    const midY = 0.5 * avail * scale, unit = Math.min(0.5 * avail, stage * ASPECT) * scale, halfW = 0.5 * stage * scale;
    gl.uniform1f(this.u.uMidY, midY);
    gl.uniform1f(this.u.uUnit, unit);
    gl.uniform1f(this.u.uHalfW, halfW);
    gl.uniform1f(this.u.uPhase, this.phase);
    // wave height: the base follows section dynamics (spread non-linearly), plus the onset impact; approaching the ceiling softly near the top
    const base = 0.04 + 0.32 * Math.pow(Math.max(0, E), M.expand) + 0.04 * low;
    const punchW = 0.12 + 0.28 * snap;                                                    // a classical key strike is a swell, an electronic / DnB drum hit is a punch
    gl.uniform1f(this.u.uAmp, 0.012 + L * soft(M.gain * (base + M.punch * punchW * hit), 0.45, 0.62));
    // dispersion spread: bright sound (mids and highs) and bar starts spread it; soft saturation (linear would sit at 1.7 constantly with no movement), opening a little more on onsets
    const spreadRaw = (0.5 + 0.5 * D) * (0.3 * E + 1.1 * mid + 0.6 * high + 0.6 * this.bar);
    gl.uniform1f(this.u.uSpread, Math.min(1.7, 0.12 + L * (M.spread * 1.35 * (1 - Math.exp(-spreadRaw / 1.3)) + 0.3 * hit)));   // with too much spread the copies move against the main wave and look like a pile of wrinkles: capped
    gl.uniform1f(this.u.uGlow, 0.011 + L * (0.007 * E + 0.01 * low + 0.012 * hit));
    gl.uniform1f(this.u.uRipple, L * Math.min(1.1, D) * (0.06 * E + 0.16 * high + 0.08 * mid));
    gl.uniform1f(this.u.uLight, this.light ? 1 : 0);
    gl.uniform3f(this.u.uCore, this.core[0], this.core[1], this.core[2]);
    this.pal.forEach((c, i) => gl.uniform3f(this.u["uPal" + i], c[0], c[1], c[2]));
    this.dpal.forEach((c, i) => gl.uniform3f(this.u["uDark" + i], c[0], c[1], c[2]));
    gl.disable(gl.SCISSOR_TEST);
    gl.clear(gl.COLOR_BUFFER_BIT);
    // only compute the area near the wave (clearing the rest to transparent); coordinates from the bottom-left corner, like gl_FragCoord
    const x0 = Math.max(0, Math.floor(0.5 * W - SCISSOR_HALF * halfW)), x1 = Math.min(W, Math.ceil(0.5 * W + SCISSOR_HALF * halfW));
    const y0 = Math.max(0, Math.floor(midY - unit) - 1), y1 = Math.min(H, Math.ceil(midY + unit) + 1);
    if (x1 > x0 && y1 > y0) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(x0, y0, x1 - x0, y1 - y0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
  }
}
