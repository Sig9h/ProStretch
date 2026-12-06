// slider.js — the thick slider: a rounded-rectangle bar (like the volume / brightness bars in Control Center), not a thin line. The name and value are written inside the bar.
//
// Interaction ("relative", like the system's thick sliders): press anywhere and drag sideways, and the value follows the finger starting from its current value, without jumping on press;
// a tap without dragging = jump to the tapped position; double click / double tap = back to the default; arrow keys adjust step by step, Home resets to the default.
// Vertical ones (vertical: true, used by the EQ) drag up and down; otherwise the same.
// Haptics (haptics.js): one per step while dragging; a rigid one when landing on a default in the middle or hitting an end.
//
//   const s = new BarSlider(el, { min: -12, max: 12, step: 0.5, value: 0, def: 0, label: "Formant", format: (v) => "+2",
//                                 origin: 0 (value the fill starts from; default min), marks: ["L", "C", "R"] (optional), oninput: (v) => … (while dragging), onchange: (v) => … (on release) });
//   s.set(3);  s.value;  s.disabled = true;
import { valueHaptic } from "../platform/haptics.js";

export class BarSlider {
  constructor(el, { min = 0, max = 1, step = 0, value = 0, def = value, origin = min, label = "", ariaLabel = label, format = String, vertical = false, marks = null, tick = 0, oninput = null, onchange = null, onhold = null } = {}) {
    Object.assign(this, { el, min, max, step, def, origin, format, vertical, oninput, onchange, onhold });
    // haptics: one per step (tick). If not given, about twenty steps (multiples of step when there is a step); a default in the middle (formant, balance, EQ) is a detent
    this.tick = tick || (step ? step * Math.max(1, Math.ceil((max - min) / step / 24)) : (max - min) / 24);
    this.detent = def > min && def < max ? def : null;
    el.classList.add("bar-slider");
    if (vertical) el.classList.add("vertical");
    if (origin > min) el.classList.add("bipolar");                 // origin not at the far left (formant, balance, EQ): draw a thin line at the origin
    el.setAttribute("role", "slider");
    el.setAttribute("aria-label", ariaLabel);
    el.setAttribute("aria-valuemin", String(min));
    el.setAttribute("aria-valuemax", String(max));
    if (vertical) el.setAttribute("aria-orientation", "vertical");
    el.tabIndex = 0;
    // marks: three labels written at the left, centre and right inside the bar (balance's "L C R"); when present, the name and value are not written
    const text = marks ? `<span class="bs-text bs-marks">${marks.map((m) => `<span>${m}</span>`).join("")}</span>` : `<span class="bs-text"><span class="bs-label"></span><b class="bs-value"></b></span>`;
    el.innerHTML = `<i class="bs-fill"></i><i class="bs-thumb"></i>${vertical ? "" : text}`;
    this.fill = el.querySelector(".bs-fill"); this.thumb = el.querySelector(".bs-thumb");
    this.labelEl = el.querySelector(".bs-label"); this.valueEl = el.querySelector(".bs-value");
    if (this.labelEl) this.labelEl.textContent = label;
    this._bind();
    this.set(value, false);
  }
  get value() { return this._value; }
  /** another range for the same bar (the value is kept where it still fits, and brought inside where it does not; nobody is notified) */
  setRange(min, max) {
    if (min === this.min && max === this.max) return;
    this.min = min; this.max = max;
    this.el.setAttribute("aria-valuemin", String(min)); this.el.setAttribute("aria-valuemax", String(max));
    const v = this._value; this._value = undefined; this.set(v, false);
  }
  get disabled() { return this.el.classList.contains("disabled"); }
  set disabled(on) { this.el.classList.toggle("disabled", !!on); this.el.setAttribute("aria-disabled", String(!!on)); this.el.tabIndex = on ? -1 : 0; }
  _frac(v) { return (v - this.min) / (this.max - this.min); }
  _snap(v) {
    v = Math.max(this.min, Math.min(this.max, v));
    if (this.step) v = Math.round((v - this.min) / this.step) * this.step + this.min;
    return Math.round(v * 1e6) / 1e6;
  }
  /** Set the value. notify: false = no callback, "input" = calls oninput, true = calls both. snap = false: no rounding to steps (a typed number), only clamped to the range */
  set(v, notify = true, snap = true) {
    v = snap ? this._snap(v) : Math.round(Math.max(this.min, Math.min(this.max, v)) * 1e6) / 1e6;
    const changed = v !== this._value, before = this._value;
    this._value = v;
    if (changed && notify && before !== undefined) valueHaptic(before - this.min, v - this.min, { tick: this.tick, detent: this.detent == null ? null : this.detent - this.min, min: 0, max: this.max - this.min });
    const p = this._frac(v), o = this._frac(Math.max(this.min, Math.min(this.max, this.origin)));
    // Fill: from the origin to the thumb line. Inside the bar the line runs from 5px off one edge to 5px off the other (see .bs-thumb in styles/controls.css); the fill's end at the line uses the same formula,
    // while the end at the origin sits flush with the edge (0 / 1) without the 5px
    const at = (f) => (f <= 0 ? "0px" : f >= 1 ? "100%" : `calc(5px + (100% - 10px) * ${f.toFixed(4)})`), thumbAt = `calc(5px + (100% - 10px) * ${p.toFixed(4)})`;
    // The line does not sit on the fill's edge but entirely inside the fill: the fill extends PAST beyond the line's end (the line is 4px wide, with a little background showing on each side).
    // When the value is exactly at the origin there is no fill and no extension. Whatever extends beyond the bar is clipped by the bar itself
    const PAST = 6, pad = p === o ? "0px" : `${PAST}px`;
    const lo = p <= o ? `calc(${thumbAt} - ${pad})` : at(o), hi = p <= o ? at(o) : `calc(${thumbAt} + ${pad})`, far = `calc(100% - (${hi}))`;
    if (this.vertical) { this.fill.style.bottom = lo; this.fill.style.top = far; this.fill.style.height = "auto"; }
    else { this.fill.style.left = lo; this.fill.style.right = far; this.fill.style.width = "auto"; }
    this.thumb.style.setProperty("--f", p.toFixed(4));                         // position of the line (0..1)
    this.el.style.setProperty("--o", `${(o * 100).toFixed(2)}%`);
    const text = this.format(v);
    if (this.valueEl) this.valueEl.textContent = text;
    this.el.setAttribute("aria-valuenow", String(v));
    this.el.setAttribute("aria-valuetext", text);
    if (changed && notify) { if (this.oninput) this.oninput(v); if (notify === true && this.onchange) this.onchange(v); }
    return changed;
  }
  _bind() {
    const el = this.el;
    let drag = null, lastTap = 0, holdT = 0;
    const along = (e) => (this.vertical ? -e.clientY : e.clientX);
    el.addEventListener("pointerdown", (e) => {
      if (this.disabled || e.button > 0) return;
      const now = performance.now();
      if (now - lastTap < 300) { lastTap = 0; drag = null; this.set(this.def); return; }      // double tap: back to the default (lastTap = when the previous press began, if it was a tap and not a drag)
      const r = el.getBoundingClientRect();
      drag = { id: e.pointerId, a0: along(e), v0: this._value, size: Math.max(1, this.vertical ? r.height : r.width), moved: false, rect: r, start: this._value, at: now };
      try { el.setPointerCapture(e.pointerId); } catch { /* synthetic event: does not affect dragging */ }
      window.addEventListener("pointerup", outside, true); window.addEventListener("blur", blurred);
      el.classList.add("active");
      // holding still (0.45 s): goes to onhold (pops up the small "type an exact number" menu); this press counts neither as a tap nor a drag
      clearTimeout(holdT);
      if (this.onhold) holdT = setTimeout(() => { holdT = 0; if (!drag || drag.moved) return; drag = null; lastTap = 0; unwatch(); el.classList.remove("active"); this.onhold(); }, 450);
    });
    el.addEventListener("contextmenu", (e) => { if (this.onhold) e.preventDefault(); });
    el.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      if (e.pointerType === "mouse" && e.buttons === 0) { end(e, true); return; }      // still dragging with no button pressed: the release was missed (same as knob.js)
      const d = along(e) - drag.a0;
      if (!drag.moved && Math.abs(d) < 4) return;
      drag.moved = true; clearTimeout(holdT); holdT = 0;
      this.set(drag.v0 + (d / drag.size) * (this.max - this.min), "input");
    });
    const end = (e, cancelled) => {
      clearTimeout(holdT); holdT = 0;
      if (!drag || e.pointerId !== drag.id) return;
      const d = drag; drag = null;
      unwatch();
      el.classList.remove("active");
      lastTap = d.moved || cancelled ? 0 : d.at;            // only a tap can be the first half of a double tap: pressing again right after a drag goes on dragging
      if (!d.moved && !cancelled) {                         // just a tap: jump to the tapped position
        const f = this.vertical ? (d.rect.bottom - e.clientY) / d.rect.height : (e.clientX - d.rect.left) / d.rect.width;
        this.set(this.min + Math.max(0, Math.min(1, f)) * (this.max - this.min), "input");
      }
      if (this._value !== d.start && this.onchange) this.onchange(this._value);
    };
    el.addEventListener("pointerup", (e) => end(e, false));
    el.addEventListener("pointercancel", (e) => end(e, true));
    // the release never reached the slider (capture lost then released outside, window switched while dragging): a release / blur heard on the page also ends it, leaving the value where it was dragged (see knob.js).
    // The page is only listened to while a press lasts, so a slider that has left the page is not kept alive by the window
    const unwatch = () => { window.removeEventListener("pointerup", outside, true); window.removeEventListener("blur", blurred); };
    const outside = (e) => { if (drag && e.target !== el && !el.contains(e.target)) end(e, true); if (!drag) unwatch(); };
    const blurred = () => { if (drag) end({ pointerId: drag.id }, true); unwatch(); };
    el.addEventListener("keydown", (e) => {
      if (this.disabled) return;
      const k = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key];
      const unit = this.step || (this.max - this.min) / 50;
      if (k) { e.preventDefault(); e.stopPropagation(); this.set(this._value + k * unit); }
      else if (e.key === "Home") { e.preventDefault(); this.set(this.def); }
    });
  }
}

/**
 * the EQ's vertical sliders: the value written above each band, the frequency below.
 *   const eq = new EqBands(host, { freqs: [60, …], range: 12, gains: [0, …], oninput: (gains, i) => …, onchange: (gains) => … });
 *   eq.set([…]);  eq.gains;  eq.disabled = true;
 */
export class EqBands {
  constructor(host, { freqs, range = 12, gains = null, oninput = null, onchange = null } = {}) {
    this.host = host; this.oninput = oninput; this.onchange = onchange;
    host.classList.add("eq-bands");
    host.innerHTML = "";
    const fmtHz = (f) => (f >= 1000 ? `${+(f / 1000).toFixed(1)}k` : String(f));
    const fmtDb = (v) => (v === 0 ? "0" : `${v > 0 ? "+" : ""}${v}`);
    this.values = [];
    this.sliders = freqs.map((f, i) => {
      const band = document.createElement("div");
      band.className = "eq-band";
      band.innerHTML = `<b class="eq-val"></b><div></div><span class="eq-freq">${fmtHz(f)}</span>`;
      host.appendChild(band);
      const val = band.querySelector(".eq-val");
      this.values.push(val);
      const s = new BarSlider(band.children[1], {
        min: -range, max: range, step: 0.5, tick: 1, value: gains ? gains[i] : 0, def: 0, origin: 0, vertical: true, ariaLabel: `${fmtHz(f)} Hz`, format: (v) => `${fmtDb(v)} dB`,
        oninput: (v) => { val.textContent = fmtDb(v); if (this.oninput) this.oninput(this.gains, i); },
        onchange: () => { if (this.onchange) this.onchange(this.gains); },
      });
      val.textContent = fmtDb(s.value);
      return s;
    });
    this._fmtDb = fmtDb;
  }
  get gains() { return this.sliders.map((s) => s.value); }
  set(gains) { this.sliders.forEach((s, i) => { s.set(gains[i] || 0, false); this.values[i].textContent = this._fmtDb(s.value); }); }
  get disabled() { return this.host.classList.contains("disabled"); }
  set disabled(on) { this.host.classList.toggle("disabled", !!on); for (const s of this.sliders) s.disabled = on; }
}
