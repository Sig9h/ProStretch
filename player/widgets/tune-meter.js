// tune-meter.js — the indicator next to the big numbers in the top bar while the tempo / pitch knobs are turned (shown only while turning).
//
// Drawn in the same spirit as the flowing wave below: a few translucent light bands overlapping with slightly offset phases, a bright core along the middle, and a glowing head at the end.
// In dark mode colours add (bright where they overlap); in light mode they overlap translucently with a soft glow (bright colours cannot add up to light on a white background).
// Tempo: the band grows from the left to the current multiplier (log scale ×0.25 … ×4), its colour taken from a palette by multiplier (×0.25 mint → ×1 blue → ×4 purple, no red).
//       Ripples flow right along the band: the higher the multiplier, the denser and faster they flow.
// Pitch: an S-shaped track (down on the left, up on the right: lower pitches below, higher above), growing from 0 in the middle to the current pitch.
//       Ripple density follows the pitch (denser going up, more relaxed going down, like frequency itself); amber to orange going up, teal to blue going down.
// Drawn on a canvas; every frame only while visible (requestAnimationFrame), stopping once hidden.
// A changed value does not snap: the drawn position (cur) chases the real value (time constant FOLLOW seconds), so the band glides while the knob jumps step by step.
// Both ends fade out with a mask (.nb-meter in styles/layout.css): the band and track dissolve at the edges rather than being cut off by the canvas.
import { DARK } from "../platform/theme.js";

const TAU = Math.PI * 2;
const FOLLOW = 0.085;                   // time constant (seconds) for the drawn value catching up with the real one
const CALM = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;      // asked once: draw() runs every frame, and the list follows the setting by itself
const smooth = (x) => { x = Math.min(1, Math.max(0, x)); return x * x * (3 - 2 * x); };
const hex = (c) => [1, 3, 5].map((k) => parseInt(c.slice(k, k + 2), 16));
const rgba = (c, a) => { const [r, g, b] = Array.isArray(c) ? c : c.startsWith("rgb(") ? c.slice(4, -1).split(",").map(Number) : hex(c); return `rgba(${r},${g},${b},${a})`; };
// pitch colours (Apple system colours; one step brighter in dark mode): [start, end, a slightly shifted third strand]
const PITCH = {
  up: { light: ["#ffcc00", "#ff9500", "#ffb340"], dark: ["#ffd60a", "#ff9f0a", "#ffc94d"] },
  down: { light: ["#32ade6", "#007aff", "#5856d6"], dark: ["#64d2ff", "#0a84ff", "#5e5ce6"] },
};

export class TuneMeter {
  constructor(canvas) {
    this.canvas = canvas; this.g = canvas.getContext("2d");
    this.kind = null; this.value = 0; this.range = 12;
    this.raf = 0; this.last = 0; this.running = false; this.phase = 0; this.shown = 0;
    this.cur = null;                    // the drawn value (chasing value)
  }
  /** kind = "speed" (value = multiplier) or "pitch" (value = semitones, range = limits) */
  set(kind, value, range = 12) {
    if (kind !== this.kind || !this.running || this.cur == null) this.cur = value;      // just appeared, or the kind changed: start right at this value instead of gliding from elsewhere
    this.kind = kind; this.value = value; this.range = range;
    if (!this.running) this.draw(0);
  }
  start() { if (this.running) return; this.running = true; this.last = 0; const loop = (ts) => { if (!this.running) return; const dt = this.last ? Math.min(0.05, (ts - this.last) / 1000) : 0; this.last = ts; this.draw(dt); this.raf = requestAnimationFrame(loop); }; this.raf = requestAnimationFrame(loop); }
  stop() { this.running = false; cancelAnimationFrame(this.raf); }

  _size() {
    const c = this.canvas, w = c.clientWidth, h = c.clientHeight, dpr = Math.min(3, window.devicePixelRatio || 1);
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    this.g.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w, h };
  }
  draw(dt) {
    const { w, h } = this._size(), g = this.g;
    g.clearRect(0, 0, w, h);
    if (w < 20 || h < 8 || !this.kind) return;
    // chase the real value: tempo by ratio (log), pitch by semitone
    if (this.cur == null || !(dt > 0) || (CALM && CALM.matches)) this.cur = this.value;
    else {
      const k = 1 - Math.exp(-dt / FOLLOW);
      if (this.kind === "speed" && this.cur > 0 && this.value > 0) this.cur = Math.pow(2, Math.log2(this.cur) + (Math.log2(this.value) - Math.log2(this.cur)) * k);
      else this.cur += (this.value - this.cur) * k;
      if (Math.abs(this.cur - this.value) < 1e-4) this.cur = this.value;
    }
    const dark = DARK.matches;
    if (this.kind === "speed") this._speed(g, w, h, dt, dark); else this._pitch(g, w, h, dt, dark);
  }

  /**
   * A glowing band. path(u) → [x, y] (u = 0..1, the position along the band); th(u) = thickness there; colors = [start, end, third strand];
   * cycles = how many ripples along the whole band; flow = how far the ripples have flowed (radians)
   */
  _ribbon(g, path, th, colors, cycles, flow, dark, x0, x1) {
    const N = 64, pts = [];
    for (let i = 0; i <= N; i++) { const u = i / N, [x, y] = path(u); pts.push({ u, x, y, t: th(u) }); }
    const grad = (c0, c1, a0, a1) => { const gr = g.createLinearGradient(x0, 0, x1, 0); gr.addColorStop(0, rgba(c0, a0)); gr.addColorStop(1, rgba(c1, a1)); return gr; };
    g.save();
    g.globalCompositeOperation = dark ? "lighter" : "source-over";
    // three strands: ripples along the same track with offset phases, each a little different in thickness and colour (like the waveform's dispersion)
    const strands = [[0, 1, colors[0], colors[1]], [2.1, 0.8, colors[1], colors[2]], [4.2, 0.65, colors[0], colors[2]]];
    for (const [off, k, c0, c1] of strands) {
      const wob = (p) => Math.sin(TAU * cycles * p.u - flow + off) * p.t * 0.42 * smooth(p.u * 6);       // ripples: held in over the first short stretch
      g.beginPath();
      pts.forEach((p, i) => { const y = p.y + wob(p) - (p.t * k) / 2; i ? g.lineTo(p.x, y) : g.moveTo(p.x, y); });
      for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; g.lineTo(p.x, p.y + wob(p) + (p.t * k) / 2); }
      g.closePath();
      g.shadowColor = rgba(c1, dark ? 0.9 : 0.55); g.shadowBlur = dark ? 10 : 7;
      g.fillStyle = grad(c0, c1, dark ? 0.22 : 0.3, dark ? 0.5 : 0.55);
      g.fill();
    }
    // bright core: a thin line along the centre of the first strand, brighter towards the end
    g.shadowBlur = dark ? 6 : 3; g.shadowColor = rgba(colors[1], dark ? 1 : 0.6);
    g.beginPath();
    pts.forEach((p, i) => { const y = p.y + Math.sin(TAU * cycles * p.u - flow) * p.t * 0.42 * smooth(p.u * 6); i ? g.lineTo(p.x, y) : g.moveTo(p.x, y); });
    g.lineWidth = 1.4; g.lineCap = "round"; g.lineJoin = "round";
    g.strokeStyle = dark ? grad("#ffffff", "#ffffff", 0.25, 0.95) : grad(colors[0], colors[1], 0.7, 1);
    g.stroke();
    // head: a glowing dot at the end
    const e = pts[pts.length - 1], r = Math.max(3.5, e.t * 0.55), halo = g.createRadialGradient(e.x, e.y, 0, e.x, e.y, r * 2.2);
    halo.addColorStop(0, rgba(colors[1], dark ? 0.6 : 0.4)); halo.addColorStop(1, rgba(colors[1], 0));
    g.shadowBlur = 0; g.fillStyle = halo; g.beginPath(); g.arc(e.x, e.y, r * 2.2, 0, TAU); g.fill();
    g.fillStyle = dark ? "#ffffff" : rgba(colors[1], 1); g.beginPath(); g.arc(e.x, e.y, 2.2, 0, TAU); g.fill();
    g.restore();
  }

  _speed(g, w, h, dt, dark) {
    const v = this.cur, f = Math.min(1, Math.max(0, (Math.log2(v) + 2) / 4));      // ×0.25 → 0, ×1 → 0.5, ×4 → 1
    const cy = h / 2, x0 = 4, x1 = w - 8, thMax = Math.min(14, h * 0.26);       // h includes 10px above and below reserved for the glow (see .nb-meter in styles/layout.css)
    // track: a thin line, with a small dot in the middle (×1)
    g.strokeStyle = dark ? "rgba(255,255,255,.14)" : "rgba(60,60,67,.16)"; g.lineWidth = 1.5; g.lineCap = "round";
    g.beginPath(); g.moveTo(x0, cy); g.lineTo(x1, cy); g.stroke();
    g.fillStyle = dark ? "rgba(255,255,255,.35)" : "rgba(60,60,67,.35)"; g.beginPath(); g.arc(x0 + (x1 - x0) / 2, cy, 1.6, 0, TAU); g.fill();
    // band: grows from the left to the current multiplier; thicker towards the right; the higher the multiplier, the denser and faster the ripples
    const end = x0 + Math.max(10, (x1 - x0) * f);
    this.phase = (this.phase + dt * TAU * 0.55 * Math.pow(v, 1.1)) % (TAU * 1000);
    const colors = [speedColor(f - 0.22, dark), speedColor(f + 0.04, dark), speedColor(f + 0.16, dark)];
    this._ribbon(g, (u) => [x0 + (end - x0) * u, cy], (u) => 2 + (thMax - 2) * smooth(0.15 + u * 0.85), colors, (1 + 2.6 * f) * ((end - x0) / (x1 - x0)) + 0.6, this.phase, dark, x0, end);
  }

  _pitch(g, w, h, dt, dark) {
    const R = this.range || 12, v = Math.max(-R, Math.min(R, this.cur)), cx = w / 2, cy = h / 2, half = w / 2 - 8, amp = Math.min(h, 34) / 2 - 5;   // swing based on the 34px layout height (the rest is room for the glow)
    // track: an S shape (like tanh), steepest in the middle and flattening towards the ends; the left end low, the right end high
    const K = 2.4, edge = (x) => (-amp * 0.62 * Math.tanh(K * x)) / Math.tanh(K);
    g.strokeStyle = dark ? "rgba(255,255,255,.16)" : "rgba(60,60,67,.18)"; g.lineWidth = 1.5; g.lineCap = "round";
    g.beginPath(); for (let i = 0; i <= 48; i++) { const x = -1 + i / 24; i ? g.lineTo(cx + x * half, cy + edge(x)) : g.moveTo(cx + x * half, cy + edge(x)); } g.stroke();
    g.fillStyle = dark ? "rgba(255,255,255,.4)" : "rgba(60,60,67,.4)"; g.beginPath(); g.arc(cx, cy, 1.8, 0, TAU); g.fill();
    const t = v / R;
    // ripples flow outwards (away from 0), with density following the pitch: twice as dense per octave
    this.phase = (this.phase + dt * TAU * 0.5 * Math.pow(2, v / 12)) % (TAU * 1000);
    if (Math.abs(t) < 0.004) return;
    const colors = PITCH[t > 0 ? "up" : "down"][dark ? "dark" : "light"], thMax = Math.min(12, h * 0.22);
    const path = (u) => { const x = t * u; return [cx + x * half, cy + edge(x)]; };
    this._ribbon(g, path, (u) => 1.5 + (thMax - 1.5) * smooth(u) * Math.min(1, 0.35 + Math.abs(t)), colors, 2.2 * Math.pow(2, v / 12) * Math.abs(t) + 0.4, this.phase, dark,
      cx, cx + t * half);                                                         // the gradient runs from 0 (start) to the current pitch (end), leftwards when pitching down
  }
}

/** the tempo bar's palette: [position on the scale (×0.25 → 0, ×1 → 0.5, ×4 → 1), light mode, dark mode] (Apple system colours, one step brighter in dark mode) */
const SPEED_STOPS = [
  [0, "#00c7be", "#63e6e2"],      // ×0.25 mint
  [0.25, "#32ade6", "#64d2ff"],   // ×0.5 teal
  [0.5, "#007aff", "#0a84ff"],    // ×1 blue
  [0.75, "#5856d6", "#5e5ce6"],   // ×2 indigo
  [1, "#af52de", "#bf5af2"],      // ×4 purple
];
/** the colour at f on the palette (0..1, beyond that the ends): mixed proportionally between the two neighbouring colours */
function speedColor(f, dark) {
  f = Math.min(1, Math.max(0, f));
  let i = 0;
  while (i < SPEED_STOPS.length - 2 && f > SPEED_STOPS[i + 1][0]) i++;
  const [a0, l0, d0] = SPEED_STOPS[i], [a1, l1, d1] = SPEED_STOPS[i + 1], t = (f - a0) / (a1 - a0);
  const rgb = (c) => [1, 3, 5].map((k) => parseInt(c.slice(k, k + 2), 16)), A = rgb(dark ? d0 : l0), B = rgb(dark ? d1 : l1);
  return `rgb(${A.map((v, k) => Math.round(v + (B[k] - v) * t)).join(",")})`;
}

/**
 * When the number changes: like a flip clock, each changed character flips on its own (the old one flipping away upwards, the new one up from below), unchanged ones stay still.
 * Characters are compared right-aligned ("−7 st" → "−11 st": the unit stays, only digits flip). On continuous changes an unfinished flip is ended immediately and the new one starts.
 * When changes come very fast (dragging the knob, less than FLIP_GAP apart) there is no flip, just a swap: dozens of flips a second are unreadable, and stacked animations
 * occasionally leave a cell stuck "half flipped" (transparent, rotated 80°), so a digit vanishes after dragging (the knob would show only ". 5").
 * Every flip also has a safety net: if it has not finished by its deadline (page stalled, browser not advancing the animation), jump straight to the final state.
 */
const FLIP_GAP = 90, FLIP_SAFE = 500;
function settle(s) {
  for (const g of s.querySelectorAll(".fl-out")) g.remove();
  if (s._anim) { try { s._anim.cancel(); } catch { /* already finished */ } s._anim = null; }
}
export function flipText(el, text) {
  if (!el) return;
  const old = el._flip;
  if (old === text) return;
  el._flip = text;
  const now = typeof performance !== "undefined" ? performance.now() : Date.now(), fast = el._flipAt != null && now - el._flipAt < FLIP_GAP;
  el._flipAt = now;
  const chars = [...text], before = old == null ? null : [...old];
  const still = old == null || fast || typeof el.animate !== "function" || !!(CALM && CALM.matches);
  clearTimeout(el._flipSafe);
  let slots = [...el.querySelectorAll(":scope > .fl")];
  if (slots.length !== chars.length) {
    el.textContent = "";
    slots = chars.map(() => { const s = document.createElement("span"); s.className = "fl"; const i = document.createElement("span"); i.className = "fl-in"; s.appendChild(i); el.appendChild(s); return s; });
  }
  slots.forEach((s, i) => {
    s.className = /[0-9+−±\u2007-]/.test(chars[i]) ? "fl d" : chars[i] === "." ? "fl p" : "fl";      // digits, signs, placeholder spaces (U+2007), decimal points: each in a fixed-width cell
    const inner = s.firstChild, prev = before ? before[before.length - (chars.length - i)] : undefined, ch = chars[i];
    const was = inner.textContent;
    inner.textContent = ch;
    const from = before && slots.length === before.length ? was : prev;          // same length: this cell's previous character; changed: the right-aligned character
    if (still) { settle(s); return; }                                             // no flip: also end any unfinished previous flip
    if (from === ch) return;
    settle(s);
    if (from != null && from !== "") {
      const g = document.createElement("span"); g.className = "fl-out"; g.textContent = from; g.setAttribute("aria-hidden", "true"); s.appendChild(g);
      g.animate([{ transform: "rotateX(0deg)", opacity: 1 }, { transform: "translateY(-28%) rotateX(80deg)", opacity: 0 }], { duration: 130, easing: "cubic-bezier(.5, 0, 1, 1)", fill: "forwards" }).onfinish = () => g.remove();
    }
    s._anim = inner.animate([{ transform: "translateY(32%) rotateX(-80deg)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 190, delay: 40, easing: "cubic-bezier(0, 0, .2, 1)", fill: "backwards" });
  });
  if (!still) el._flipSafe = setTimeout(() => { for (const s of el.querySelectorAll(":scope > .fl")) settle(s); }, FLIP_SAFE);
}
