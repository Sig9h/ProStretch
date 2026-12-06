// knob.js — knobs.
//
// How to turn it:
//   · drag: sideways or up and down; right / up increases, left / down decreases.
//     The two directions are not added together (circling would cancel out): the first movement shows which way the finger mainly moves, and it locks to that axis (lockAxis);
//     up-right / down-left mean the same thing, so whichever component is larger wins; up-left / down-right contradict each other, so one must clearly dominate before it locks.
//     After locking, if the finger turns to follow the other axis (28 px in a row almost entirely that way): switch to it, no need to lift and start again.
//   · slow drags fine-tune, fast swipes go far: for the same distance, a slow drag moves 0.4× and a fast swipe 1.5× (see dragGain).
//     Go slowly to stop on a particular step; swipe to go from one end to the other.
//   · diagonal drags count too: a thumb swiping down-left / down-right draws an arc, and counting only its small horizontal component would barely move the value by the time it reaches the screen corner.
//     As long as the locked axis's component of the movement is not too small (≥ 0.4 × the other), the finger's actual distance is used,
//     with increase or decrease decided by the locked axis only.
//   · dragging to the screen edge and holding there (locked sideways: the left / right edges; locked vertically: the top / bottom edges): the value keeps moving that way (faster the longer it is held), no need to lift and drag again
//     (the tempo knob is at the left of the screen, with little room to drag left).
//   · tap: ontap (the caller pops up a small menu: one step up / down, type a number, reset to default).
//   · double tap: back to the default (ondouble: the caller closes the menu that just popped up).
//   · hold for half a second, or right-click: onhold (the same menu).
//   · on computers the mouse wheel and arrow keys work too; Home / 0 resets to the default.
// ondrag(true / false) = started turning / released.
// Internally the value is a position in -1..1 (centre = 0, pointer up); conversion is left to the caller (map / unmap).
// Haptics (haptics.js): one per step (tick) while turning, a rigid one when landing on the default or hitting an end.
//
//   const k = new Knob(el, { value: 1, def: 1, map: (p) => 2 ** p, unmap: Math.log2, format: (v) => "×" + v.toFixed(2),
//                            step: 0.01, label: "Speed", suffix: "", unit: "", onchange: (v) => … });
// The knob centre shows only the value (no name; the name is only for screen readers); suffix is a small unit after the value ("st"), unit is only appended to what screen readers say.
import { flipText } from "./tune-meter.js";
import { valueHaptic } from "../platform/haptics.js";
const SVGNS = "http://www.w3.org/2000/svg";
const SWEEP = 135;                       // the pointer turns from -135° to +135°
const DRAG_PX = 220;                     // pixels for a full turn at a moderate drag speed (about 550 for slow drags, 150 for fast swipes)
const AXIS_LOCK = 8;                     // the finger must move this many pixels before turning starts
const AXIS_SURE = 1.5;                   // when the two directions contradict (up-left / down-right): one must be this many times the other to lock
const AXIS_GIVE_UP = 24;                 // if it still cannot tell after this distance, the larger one wins
const AXIS_SWITCH = 28;                  // after locking, this many pixels in a row almost entirely along the other axis: switch to it
const WHEEL_NOTCH = 30;                  // pixels of wheel travel for one notch
const TAP_MS = 320;                      // two taps within this many ms count as a double tap
/**
 * drag speed → multiplier. speed: the finger's speed (pixels / ms).
 * slow (≤ 0.08, 80 pixels a second) is 0.4×, fast (≥ 0.9) is 1.5×, with a smooth transition between
 */
export function dragGain(speed) {
  const t = Math.max(0, Math.min(1, ((Math.abs(speed) || 0) - 0.08) / (0.9 - 0.08)));
  return 0.4 + (1.5 - 0.4) * t * t * (3 - 2 * t);
}
const EDGE_PX = 22;                      // this close to the left / right screen edge counts as "pressed against the edge"
const EDGE_WAIT = 140;                   // after reaching the edge, wait this long (ms) before it moves on its own
/** speed while held at the edge (position / second; a full turn = 2): 0.1 at first (about 15 steps a second, easy to follow), 0.8 after holding for 2 s */
export function edgeRate(heldMs) { const t = Math.max(0, Math.min(1, heldMs / 2000)); return 0.1 + 0.7 * t * t; }
/** which axis to lock at the start. dx, dy = from where it was pressed to now (screen coordinates, down is positive). Returns "x" (sideways) / "y" (up and down) / null (cannot tell yet, wait) */
export function lockAxis(dx, dy) {
  const ax = Math.abs(dx), ay = Math.abs(dy), far = Math.max(ax, ay);
  if (far < AXIS_LOCK) return null;                                    // a tiny tremor of the finger is not a turn
  if (dx * -dy >= 0) return ax >= ay ? "x" : "y";                      // up-right / down-left (or straight sideways, straight up / down): the two directions agree
  if (ax >= AXIS_SURE * ay) return "x";
  if (ay >= AXIS_SURE * ax) return "y";
  return far >= AXIS_GIVE_UP ? (ax >= ay ? "x" : "y") : null;
}
/** how many pixels this movement counts for (positive = increase). axis = the locked axis: "x" right increases, "y" up increases.
 *  if the locked axis's component is large enough the actual distance counts (diagonal drags too), otherwise only that axis's component */
export function dragDelta(dx, dy, axis = "x") {
  const main = axis === "y" ? -dy : dx, other = axis === "y" ? dx : dy;
  return main && Math.abs(main) >= 0.4 * Math.abs(other) ? Math.sign(main) * Math.hypot(dx, dy) : main;
}
const HOLD_MS = 480;                     // how long a press counts as "holding"
let uid = 0;

export class Knob {
  constructor(el, { value = 0, def = 0, map = (p) => p, unmap = (v) => v, format = String, step = 0, tick = 0, label = "", suffix = "", unit = "", onchange = null, onhold = null, ondrag = null, ontap = null, ondouble = null }) {
    Object.assign(this, { el, def, map, unmap, format, step, tick, unit, onchange, onhold, ondrag, ontap, ondouble });      // tick: how much makes one step (for haptics)
    el.classList.add("knob");
    el.innerHTML = `<div class="knob-dial" role="slider" tabindex="0" aria-label="${label}"><div class="knob-readout" aria-hidden="true"><span class="knob-num"><b class="knob-value"></b>${suffix ? `<span class="knob-unit">${suffix}</span>` : ""}</span></div></div>`;
    this.dial = el.querySelector(".knob-dial");
    this.valueEl = el.querySelector(".knob-value");
    const svg = document.createElementNS(SVGNS, "svg");
    svg.setAttribute("viewBox", "0 0 100 100");
    // Outer ring: the track plus the value in the theme colour; inside: a glassy disc (a highlight over its upper half) with the value written on it (so no pointer dot)
    const id = `knob-sheen-${++uid}`;
    svg.innerHTML = `<defs><radialGradient id="${id}" cx="50%" cy="18%" r="75%"><stop offset="0" stop-color="#fff" stop-opacity="1"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/></radialGradient></defs>
      <path class="knob-track" d="${arc(-SWEEP, SWEEP)}"/><path class="knob-fill"/>
      <circle class="knob-face" cx="50" cy="50" r="36"/><circle class="knob-sheen" cx="50" cy="50" r="36" fill="url(#${id})"/>`;
    this.dial.prepend(svg);
    this.fill = svg.querySelector(".knob-fill");
    this.views = [];
    this._bind();
    this.set(value, false);
  }
  get value() { return this._value; }
  /** Set the value (clamped to the -1..1 position range, rounded to step); notify = whether to call onchange; snap = false skips rounding to step (a typed-in number) */
  set(v, notify = true, snap = true) {
    let p = Math.max(-1, Math.min(1, this.unmap(v)));
    let val = this.map(p);
    if (this.step && snap) { val = Math.round(Math.round(val / this.step) * this.step * 1000) / 1000; p = Math.max(-1, Math.min(1, this.unmap(val))); }
    const changed = val !== this._value, before = this._value;
    this._value = val; this._pos = p;
    // Haptics: one per step passed; a hard one when landing on the default (the detent) or reaching an end
    if (notify && changed && before !== undefined) valueHaptic(before, val, { tick: this.tick || this.step, detent: this.def, min: this.map(-1), max: this.map(1) });
    const deg = p * SWEEP;
    this.fill.setAttribute("d", Math.abs(deg) < 0.5 ? "" : arc(Math.min(0, deg), Math.max(0, deg)));
    flipText(this.valueEl, this.format(val));             // flip the characters that changed
    // the numbers a slider must state; screen readers read the text. The ends are asked each time: the caller's map may change its range (the pitch range setting)
    this.dial.setAttribute("aria-valuenow", String(val));
    this.dial.setAttribute("aria-valuemin", String(this.map(-1))); this.dial.setAttribute("aria-valuemax", String(this.map(1)));
    this.dial.setAttribute("aria-valuetext", this.format(val) + this.unit);
    for (const f of this.views) f(val, p);
    if (notify && changed && this.onchange) this.onchange(val);
  }
  setFormat(format) { this.format = format; flipText(this.valueEl, format(this._value)); for (const f of this.views) f(this._value, this._pos); }
  /** The same knob with another look (the thin slider on the detail page): the same gestures (drag, tap, double tap, hold) and the same value. render(value, position -1..1) is called on every change */
  attach(el, render) { if (render) { this.views.push(render); render(this._value, this._pos); } this._bind(el); }

  _bind(d = this.dial) {
    const act = (on) => { this.el.classList.toggle("active", on); if (d !== this.dial) d.classList.toggle("active", on); };
    let start = null, lastTap = 0, hold = 0;
    // pushed against the screen edge: keep moving a little every frame
    let edgeRaf = 0;
    const edgeStop = () => { if (edgeRaf) cancelAnimationFrame(edgeRaf); edgeRaf = 0; if (start) start.edge = 0; };
    const edgeStep = (now) => {
      edgeRaf = 0;
      if (!start || !start.edge) return;
      const held = now - start.edgeAt, dt = Math.min(50, now - start.edgeLast); start.edgeLast = now;
      if (held > EDGE_WAIT) {
        start.raw = Math.max(-1, Math.min(1, start.raw + start.edge * edgeRate(held - EDGE_WAIT) * dt / 1000));
        this._setPos(start.raw);
      }
      edgeRaf = requestAnimationFrame(edgeStep);
    };
    const edgeCheck = (x, y) => {
      // locked horizontally: watch the left and right edges (right = increase); locked vertically: the top and bottom edges (top = increase)
      const w = window.innerWidth || document.documentElement.clientWidth, h = window.innerHeight || document.documentElement.clientHeight;
      const dir = start.axis === "y" ? (y <= EDGE_PX ? 1 : y >= h - EDGE_PX ? -1 : 0) : x <= EDGE_PX ? -1 : x >= w - EDGE_PX ? 1 : 0;
      if (dir === (start.edge || 0)) return;
      start.edge = dir;
      if (!dir) { edgeStop(); return; }
      start.edgeAt = start.edgeLast = performance.now();
      if (!edgeRaf) edgeRaf = requestAnimationFrame(edgeStep);
    };
    const end = () => { clearTimeout(hold); hold = 0; edgeStop(); if (!start) return null; const s = start; start = null; act(false); if (this.ondrag) this.ondrag(false); return s; };
    d.addEventListener("pointerdown", (e) => {
      if (e.button > 0) return;
      e.preventDefault();
      // raw: the position before rounding to steps (dragging slowly, one step takes several moves to cross, so it cannot be recomputed each time from the rounded position)
      start = { id: e.pointerId, x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, lt: performance.now(), v: 0, raw: this._pos, axis: null, moved: false };
      try { d.setPointerCapture(e.pointerId); } catch { /* synthetic events / old browsers: moves stop arriving once the pointer leaves the knob; turning still works */ }
      act(true);
      if (this.ondrag) this.ondrag(true);
      // held still: open the menu (any movement counts as turning, and then there is no menu)
      clearTimeout(hold);
      if (this.onhold) hold = setTimeout(() => { hold = 0; if (start && !start.moved) { end(); lastTap = 0; this.onhold(); } }, HOLD_MS);
    });
    d.addEventListener("pointermove", (e) => {
      if (!start || e.pointerId !== start.id) return;
      // a mouse still "dragging" with no button pressed: its release never arrived (see the note below on lost releases). End here; this move does not count
      if (e.pointerType === "mouse" && e.buttons === 0) { end(); return; }
      if (!start.moved) {
        if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > AXIS_LOCK) start.drifted = true;      // it moved (even if only vertically): releasing does not count as a tap
        start.axis = lockAxis(e.clientX - start.x, e.clientY - start.y);
        if (!start.axis) return;                                               // the direction is not clear yet
        start.moved = true; start.cross = 0; start.lx = e.clientX; start.ly = e.clientY; start.lt = performance.now();   // measure from here: the few pixels spent getting started do not count (otherwise the value would jump)
        return;
      }
      const now = performance.now(), dx = e.clientX - start.lx, dy = e.clientY - start.ly, dt = Math.max(1, now - start.lt);
      // switching to the other direction mid-drag: switch once enough sideways movement builds up (back-and-forth jitter cancels out and never builds up; any real movement along the locked direction resets it)
      const main = start.axis === "y" ? dy : dx, other = start.axis === "y" ? dx : dy;
      if (Math.abs(other) > 2.5 * Math.abs(main)) start.cross += other; else start.cross = 0;
      if (Math.abs(start.cross) >= AXIS_SWITCH) { start.axis = start.axis === "y" ? "x" : "y"; start.cross = 0; edgeStop(); }
      const px = dragDelta(dx, dy, start.axis);
      start.lx = e.clientX; start.ly = e.clientY; start.lt = now;
      edgeCheck(e.clientX, e.clientY);
      if (!px) return;
      start.v = 0.6 * start.v + 0.4 * (Math.abs(px) / dt);                     // smooth the speed a little (the interval between single events is very uneven)
      start.raw = Math.max(-1, Math.min(1, start.raw + (px / DRAG_PX) * 2 * dragGain(start.v)));
      this._setPos(start.raw);
    });
    const up = (e) => {
      const s = end();
      if (!s || s.moved || s.drifted || e.type === "pointercancel") return;
      // no drag: it was a tap. Two taps close together = back to the default, otherwise it goes to the caller (which opens the menu)
      const now = performance.now();
      if (now - lastTap < TAP_MS) { lastTap = 0; this.set(this.def); if (this.ondouble) this.ondouble(); }
      else { lastTap = now; if (this.ontap) this.ontap(); }
    };
    d.addEventListener("contextmenu", (e) => { if (!this.onhold) return; e.preventDefault(); end(); this.onhold(); });
    d.addEventListener("pointerup", up);
    d.addEventListener("pointercancel", up);
    // Cases where the release never reaches the knob (with a mouse this shows as the knob still turning when the mouse moves with no button pressed):
    //   · the pointer capture was lost mid-drag (the browser took it back, something else took it, setPointerCapture failed) and the mouse was released outside the knob:
    //     pointerup goes to the element under the mouse and the knob never gets it; a mouse keeps the same pointer id, so moving back over the knob would turn it again
    //   · the user switched to another window or app while dragging and released there
    // So releases are also watched on the whole page (those outside the knob; one on the knob is handled by up above, which also tells a tap apart) and the window losing focus;
    // either ends the drag without counting as a tap. The "no button pressed" check in pointermove above is the last safety net
    window.addEventListener("pointerup", (e) => { if (start && e.pointerId === start.id && e.target !== d && !d.contains(e.target)) end(); }, true);
    window.addEventListener("blur", () => { if (start) end(); });
    // Wheel: a mouse sends one large event per notch, a trackpad a stream of small ones. The distance is added up and one notch taken per WHEEL_NOTCH of it
    // (at most one per event), so a light swipe on a trackpad does not throw the knob to its end
    let wheel = 0, wheelAt = 0;
    d.addEventListener("wheel", (e) => {
      e.preventDefault();
      const dy = e.deltaMode ? e.deltaY * WHEEL_NOTCH : e.deltaY, now = performance.now();
      if (now - wheelAt > 250 || Math.sign(dy) !== Math.sign(wheel)) wheel = 0;
      wheelAt = now; wheel += dy;
      if (Math.abs(wheel) >= WHEEL_NOTCH) { this._nudge(-Math.sign(wheel), 0.04); wheel = 0; }
    }, { passive: false });
    d.addEventListener("keydown", (e) => {
      const k = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key];
      if (k) { e.preventDefault(); this._nudge(k, 0.05); }
      else if (e.key === "Home" || e.key === "0") this.set(this.def);
    });
  }
  _setPos(p) { this.set(this.map(Math.max(-1, Math.min(1, p)))); }
  /** one notch of the wheel or one arrow key: `by` along the dial, and never less than one step of the value (a coarse step would otherwise round straight back) */
  _nudge(dir, by) {
    const before = this._value;
    this._setPos(this._pos + dir * by);
    if (this._value === before && this.step) this.set(before + dir * this.step);
  }
}

function arc(a0, a1) {
  const r = 44, pt = (a) => { const t = ((a - 90) * Math.PI) / 180; return `${(50 + r * Math.cos(t)).toFixed(2)} ${(50 + r * Math.sin(t)).toFixed(2)}`; };
  return `M ${pt(a0)} A ${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${pt(a1)}`;
}
