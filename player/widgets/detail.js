// detail.js — the scrolling waveform in the detail view: the playhead stays in the middle and the waveform moves right to left; much finer than the progress bar's (dozens of bins per second).
//
// What is drawn (top to bottom):
//   · a scale along the top: beats for songs with beats (the first beat of a bar longer), seconds otherwise
//   · the waveform: one vertically mirrored shape; left of the playhead (played) in the tint colour, right of it grey
//   · the loop range: a background block from A to B (tint colour when on, grey when off), a vertical line at each end, with A / B written on top
//   · a vertical line in the middle: the playhead
//
// Interaction:
//   · press and drag sideways: the waveform follows the finger (the song keeps playing); on release it jumps to the position under the centre
//   · tap: jump to the tapped position
//   · pinch with two fingers: zoom in / out (width per second)
//   · keyboard: ← / → move 1 s, Shift moves 5 s
//
//   const d = new DetailWave({ position: () => seconds, onseek: (seconds) => …, ontime: (seconds, dragging) => … });
//   d.mount(host);  d.setTrack(duration);  d.setPeaks(peaks, ready);  d.setBeats((from, to) => [{ time, accent }]);
//   d.setLoop({ a, b, on });  d.show(true / false);
import { haptic } from "../platform/haptics.js";
import { DARK } from "../platform/theme.js";
import { fmtTime } from "../core.js";

const PX_MIN = 6, PX_MAX = 480, PX_DEFAULT = 64;      // CSS pixels per second (default: about 6 s per screen on a phone)
const RULER = 22;                                       // height of the scale strip at the top
const COL = 2;                                          // roughly how many pixels a waveform column takes
const TAP_SLOP = 6;                                     // a finger moving less than this counts as "a tap"
const FLAG_SHRINK = 220;                                // how long (ms) the marker takes to shrink back after release
const FLAG_HOLD = 400, FLAG_HIT = 24;                    // hold an A / B marker this long (ms) and this close (pixels) for it to count as "moving it"
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const DPR_CAP = typeof navigator !== "undefined" && /Android/.test(navigator.userAgent) ? 2 : 3;      // only lowered on Android (iPhone's 3× screens are drawn at full scale; fast enough there)

export class DetailWave {
  constructor({ position = () => 0, onseek = null, ontime = null, onflag = null } = {}) {
    this.position = position; this.onseek = onseek; this.ontime = ontime;
    this.onflag = onflag;                               // { begin(which) → allowed, move(which, seconds), end(which) }: dragging the A / B markers on the waveform
    this.flagOn = null;                                 // the marker being dragged ("a" / "b")
    this.shrink = null;                                 // after release: { which, t0, from }, shrinking back from that size
    this.grow = null;                                   // the finger has just pressed a marker but not long enough yet: { which, t0 }; the marker grows slightly and the waveform holds still (the song plays on)
    this.duration = 0; this.peaks = null; this.ready = 0;
    this.beats = null;                                  // (from, to) => [{ time, accent }]
    this.loop = null;                                   // { a, b, on } (seconds; a / b may be only one of them)
    this.px = PX_DEFAULT;
    this.drag = null;                                   // dragging: { pos } (which second of the song is under the centre)
    this.peekAt = null;                                 // the position others should look at (while holding A / B to adjust it, the waveform stops at that point)
    this.shown = false; this.raf = 0; this.colors = null; this.last = -1;
    this.el = document.createElement("div");
    this.el.className = "dt-canvas";
    this.el.tabIndex = 0;
    this.el.setAttribute("role", "slider");
    this.el.setAttribute("aria-label", "Waveform");
    this.el.setAttribute("aria-valuemin", "0");
    this.said = -1; this.saidMax = -1;                  // the whole seconds (position, duration) last written for screen readers
    this.canvas = document.createElement("canvas");
    this.el.appendChild(this.canvas);
    DARK.addEventListener("change", () => this.retheme());
    this._bind();
  }
  mount(host) { host.appendChild(this.el); return this; }
  setTrack(duration) { this.duration = Math.max(0, duration || 0); this.peaks = null; this.ready = 0; this.drag = null; this.last = -1; this._kick(); }
  setDuration(duration) { if (duration > 0 && duration !== this.duration) { this.duration = duration; this.last = -1; this._kick(); } }
  setPeaks(peaks, ready = 1) { this.peaks = peaks || null; this.ready = peaks ? ready : 0; this.last = -1; this._kick(); }
  setBeats(fn) { this.beats = fn || null; this.last = -1; this._kick(); }
  setLoop(loop) { this.loop = loop || null; this.last = -1; this._kick(); }
  /** first set the centre to second sec (without seeking the song; null = back to the playing position) */
  peek(sec) { this.peekAt = sec == null ? null : sec; this.last = -1; this._kick(); }
  /** the theme changed (light / dark): reread the colours */
  retheme() { this.colors = null; this.last = -1; this._kick(); }
  show(on) {
    this.shown = !!on;
    if (!on) { cancelAnimationFrame(this.raf); this.raf = 0; this.drag = null; return; }
    this.colors = null; this.last = -1; this._kick();
  }
  /** how far the markers have grown now (0 = normal, 1 = held and dragged): grows slowly on press, shrinks slowly on release */
  _grown(id) {
    const ease = (t) => t * t * (3 - 2 * t), now = performance.now();
    if (this.flagOn === id) return 1;
    if (this.grow && this.grow.which === id) return ease(Math.min(1, (now - this.grow.t0) / FLAG_HOLD));
    if (this.shrink && this.shrink.which === id) return this.shrink.from * (1 - ease(Math.min(1, (now - this.shrink.t0) / FLAG_SHRINK)));
    return 0;
  }
  _kick() { if (this.shown && !this.raf) this.raf = requestAnimationFrame(() => this._frame()); }
  _frame() {
    this.raf = 0;
    if (!this.shown) return;
    const pos = this.drag ? this.drag.pos : clamp((this.peekAt != null ? this.peekAt : this.position()) || 0, 0, this.duration || 0);
    // nothing changed, position included: no redraw (no wasted power while paused)
    if (this.grow || this.shrink) this.last = -1;       // a marker is growing / shrinking back: draw every frame
    if (this.shrink && performance.now() - this.shrink.t0 > FLAG_SHRINK) this.shrink = null;
    // the canvas changed size or moved to a screen with another pixel ratio: redraw even when paused (the old bitmap would be stretched to the new box)
    const key = pos * 1000 + this.px * 1e-3, c = this.canvas, resized = c.clientWidth !== this.w || c.clientHeight !== this.h || (window.devicePixelRatio || 1) !== this.ratio;
    if (key !== this.last || resized) { this.last = key; this.draw(pos); this._aria(pos); if (this.ontime) this.ontime(pos, !!this.drag || this.peekAt != null); }
    this.raf = requestAnimationFrame(() => this._frame());
  }
  /** what screen readers hear: the position in whole seconds (written only when the second changes, not every frame) */
  _aria(pos) {
    const sec = Math.floor(pos), max = Math.ceil(this.duration);
    if (max !== this.saidMax) { this.saidMax = max; this.el.setAttribute("aria-valuemax", String(max)); }
    if (sec !== this.said) { this.said = sec; this.el.setAttribute("aria-valuenow", String(sec)); this.el.setAttribute("aria-valuetext", fmtTime(sec)); }
  }
  _colors() {
    if (!this.colors) {
      const cs = getComputedStyle(this.el), v = (k, d) => cs.getPropertyValue(k).trim() || d;
      this.colors = { played: v("--wave-played", "#9aa2ff"), rest: v("--dt-rest", "rgba(120,120,128,.5)"), tick: v("--label3", "rgba(120,120,128,.4)"), bar: v("--label2", "rgba(120,120,128,.7)"),
        head: v("--label", "#fff"), tint: v("--tint", "#9aa2ff"), onTint: v("--on-tint", "#0f1236"), onBar: v("--bg-elev", "#1c1c1e") };
    }
    return this.colors;
  }
  draw(pos) {
    const c = this.canvas, w = c.clientWidth, h = c.clientHeight;
    if (!w || !h) return;
    this.w = w; this.h = h; this.ratio = window.devicePixelRatio || 1;
    // The whole picture is redrawn every frame: pixel count goes with the square of the ratio. On Android, 2.6–3.5× screens are drawn at 2×, about half the pixels per frame; the waveform is vertical bars and looks no different
    const dpr = Math.min(DPR_CAP, window.devicePixelRatio || 1);
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const g = c.getContext("2d"), col = this._colors(), px = this.px, cx = w / 2;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    // How far the whole picture has moved left: snapped to the screen's physical pixels first (the only rounding per frame), and everything is positioned from this number: waveform, scale and A / B move together.
    // Each tick's own position (seconds × pixels per second) is then rounded to a whole pixel; that number depends only on its time in the song, not on the current position, so the spacing between ticks never changes.
    // Rounding once overall, instead of letting every tick round its own "on-screen position": otherwise, as the position moves, some lines round up this frame and others not, the spacing wavers by a pixel and looks twitchy
    const off = Math.round((cx - pos * px) * dpr) / dpr;
    const xOf = (sec) => off + sec * px, lineAt = (sec) => off + Math.round(sec * px) + 0.5, from = pos - cx / px, to = pos + cx / px;
    const top = RULER + 6, bottom = h - 6, mid = (top + bottom) / 2, half = (bottom - top) / 2;

    // background of the loop range
    const L = this.loop;
    if (L && L.a != null && L.b != null && L.b > from && L.a < to) {
      const x0 = Math.max(0, xOf(L.a)), x1 = Math.min(w, xOf(L.b));
      g.globalAlpha = L.on ? 0.16 : 0.1;
      g.fillStyle = L.on ? col.tint : col.bar;
      g.fillRect(x0, RULER, x1 - x0, h - RULER);
      g.globalAlpha = 1;
    }

    // scale: beats (seconds if none)
    g.lineWidth = 1;
    const beats = this.beats ? this.beats(Math.max(0, from), Math.min(this.duration, to)) : null;
    if (beats && beats.length && px * (beats.length > 1 ? beats[1].time - beats[0].time : 1) >= 5) {
      for (const b of beats) {
        const x = lineAt(b.time);
        g.strokeStyle = b.accent ? col.bar : col.tick;
        g.beginPath(); g.moveTo(x, b.accent ? 4 : 11); g.lineTo(x, RULER); g.stroke();
        if (b.accent) { g.globalAlpha = 0.35; g.beginPath(); g.moveTo(x, RULER); g.lineTo(x, h); g.stroke(); g.globalAlpha = 1; }
      }
    } else {
      const step = px >= 40 ? 1 : px >= 20 ? 5 : 10;
      for (let s = Math.max(0, Math.ceil(from / step) * step); s <= Math.min(this.duration, to); s += step) {
        const x = lineAt(s), big = s % (step * 5) === 0;
        g.strokeStyle = big ? col.bar : col.tick;
        g.beginPath(); g.moveTo(x, big ? 4 : 11); g.lineTo(x, RULER); g.stroke();
      }
    }
    g.strokeStyle = col.tick;
    g.beginPath(); g.moveTo(0, RULER + 0.5); g.lineTo(w, RULER + 0.5); g.stroke();

    // The waveform: one vertically mirrored shape; first draw it all grey, then clip the part left of the playhead and draw it in the tint colour.
    // Each column maps to a fixed stretch of the song (a whole number of bins: column k is always bins k·m … (k+1)·m), so scrolling only translates the whole shape;
    // working backwards from "which screen pixel" to a stretch of the song would change the bins each column looks at whenever the position moves, so the waveform would shimmer and look different every time it scrolls past.
    // Very long songs (one bin wider than a column): one column is one bin, never finer than the data. Only the visible part of the screen is drawn, equally fast whatever the song's length
    const P = this.peaks, n = P ? P.length : 0;
    if (n && this.duration > 0) {
      const binDt = this.duration / n, m = Math.max(1, Math.round(COL / px / binDt)), dt = m * binDt, done = Math.round(this.ready * n);
      const k0 = Math.max(0, Math.floor(from / dt) - 1), k1 = Math.min(Math.ceil(n / m) - 1, Math.ceil(to / dt) + 1);
      if (k1 >= k0) {
        const xs = [], ys = [];
        for (let k = k0; k <= k1; k++) {
          let v = 0;
          for (let i = k * m, e = Math.min(n, done, i + m); i < e; i++) if (P[i] > v) v = P[i];
          xs.push(xOf((k + 0.5) * dt)); ys.push(Math.max(0.6, v * half));
        }
        const xa = Math.max(xOf(0), xs[0] - dt * px / 2), xb = Math.min(xOf(this.duration), xs[xs.length - 1] + dt * px / 2);
        const shape = () => {
          g.beginPath();
          g.moveTo(xa, mid);
          g.lineTo(xa, mid - ys[0]);
          for (let i = 0; i < xs.length; i++) g.lineTo(xs[i], mid - ys[i]);
          g.lineTo(xb, mid - ys[ys.length - 1]); g.lineTo(xb, mid + ys[ys.length - 1]);
          for (let i = xs.length - 1; i >= 0; i--) g.lineTo(xs[i], mid + ys[i]);
          g.lineTo(xa, mid + ys[0]);
          g.closePath();
        };
        g.fillStyle = col.rest; shape(); g.fill();
        if (cx > xa) {
          g.save();
          g.beginPath(); g.rect(xa - 1, top - 2, cx - xa + 1, bottom - top + 4); g.clip();
          g.fillStyle = col.played; shape(); g.fill();
          g.restore();
        }
      }
    }

    // loop points: vertical line + label on top
    if (L) {
      g.font = "600 11px -apple-system, system-ui, sans-serif"; g.textBaseline = "middle"; g.textAlign = "center";
      for (const [sec, name] of [[L.a, "A"], [L.b, "B"]]) {
        if (sec == null || sec < from - 0.5 || sec > to + 0.5) continue;
        const x = lineAt(sec), color = L.on && L.a != null && L.b != null ? col.tint : col.bar;
        g.strokeStyle = color; g.lineWidth = 1.5;
        g.beginPath(); g.moveTo(x, RULER); g.lineTo(x, h); g.stroke();
        const id = name.toLowerCase(), held = this.flagOn === id;
        const s = 8 + 3 * (held ? 1 : this._grown(id));      // the one being held: one size larger, growing to that size over the 0.4 s from press to activation
        g.fillStyle = held ? col.tint : color;
        if (held) { g.strokeStyle = col.tint; g.lineWidth = 2.5; g.beginPath(); g.moveTo(x, RULER); g.lineTo(x, h); g.stroke(); }
        g.beginPath(); g.roundRect ? g.roundRect(x - s, 11 - s, s * 2, s * 2, held ? 7 : 5) : g.rect(x - s, 11 - s, s * 2, s * 2); g.fill();
        g.fillStyle = held || color === col.tint ? col.onTint : col.onBar; g.fillText(name, x, 11.5);
      }
      g.lineWidth = 1;
    }

    // playhead
    g.strokeStyle = col.head; g.lineWidth = 2;
    g.beginPath(); g.moveTo(cx, RULER - 4); g.lineTo(cx, h); g.stroke();
    g.fillStyle = col.head;
    g.beginPath(); g.arc(cx, RULER - 4, 3.5, 0, Math.PI * 2); g.fill();
  }

  _bind() {
    const el = this.el, pts = new Map();
    let start = null, pinch = null, hold = 0;
    // holding an A / B marker still (0.4 s): the marker follows the finger and the waveform stays put (unlike the long press on the buttons, where the finger is not on the marker, so the waveform moves)
    const flagNear = (x, centre) => {
      const L = this.loop; let best = null, bd = FLAG_HIT;
      if (!L || !this.onflag) return null;
      for (const [sec, name] of [[L.a, "a"], [L.b, "b"]]) {
        if (sec == null) continue;
        const d = Math.abs((sec - centre) * this.px - x);
        if (d < bd) { bd = d; best = name; }
      }
      return best;
    };
    const ungrow = () => {
      clearTimeout(hold); hold = 0;
      if (this.grow) { const which = this.grow.which; this.shrink = { which, t0: performance.now(), from: this._grown(which) }; this.grow = null; this.peekAt = null; this.last = -1; this._kick(); }
    };
    // start dragging a marker (held for 0.4 s, or the finger is on the small A / B square at the top and drags straight away)
    const engage = (st, which) => {
      clearTimeout(hold); hold = 0;
      if (start !== st || st.flag || pinch || !this.onflag.begin(which)) { ungrow(); return false; }
      const sec = this.loop ? this.loop[which] : null;
      this.grow = null; this.shrink = null;
      if (sec == null) { this.peekAt = null; this.onflag.end(which); return false; }
      const r2 = el.getBoundingClientRect();
      st.flag = which; st.moved = true;
      st.off = sec - (st.pos + (st.cx - r2.left - r2.width / 2) / this.px);      // the finger is not exactly on the line: record the difference so the marker does not jump
      this.flagOn = which; this.peekAt = st.pos; this.last = -1; this._kick();
      return true;
    };
    const flagEnd = () => {
      ungrow();
      if (!start || !start.flag) return false;
      const which = start.flag;
      start.flag = null; this.flagOn = null; this.peekAt = null; this.last = -1;
      this.shrink = { which, t0: performance.now(), from: 1 };
      this.onflag.end(which);
      return true;
    };
    const end = (e, commit) => {
      pts.delete(e.pointerId);
      if (start && e.pointerId === start.id && flagEnd()) { start = null; return; }
      ungrow();
      if (pinch && pts.size < 2) { pinch = null; start = null; this.drag = null; return; }      // pinch finished: no jump (lifting the remaining finger does not count as a tap either)
      if (!start || e.pointerId !== start.id) return;
      const moved = start.moved, pos = this.drag ? this.drag.pos : null, tapAt = start.tapAt;
      start = null; this.drag = null; this.last = -1;
      if (!commit || !(this.duration > 0)) return;
      if (moved && pos != null) { if (this.onseek) this.onseek(pos); }
      else if (!moved) { haptic("light"); if (this.onseek) this.onseek(clamp(tapAt, 0, this.duration)); }
    };
    el.addEventListener("pointerdown", (e) => {
      if (e.button != null && e.button > 0) return;
      // a first finger while others are still counted as down: their releases never arrived. Forget them, or every touch from now on would be taken for a pinch
      if (e.isPrimary) for (const id of [...pts.keys()]) end({ pointerId: id }, false);
      pts.set(e.pointerId, e.clientX);
      try { el.setPointerCapture(e.pointerId); } catch { /* some browsers do not allow it */ }
      if (pts.size === 2) {                              // a second finger: switch to pinching
        const xs = [...pts.values()];
        pinch = { d: Math.max(20, Math.abs(xs[0] - xs[1])), px: this.px };
        flagEnd();
        this.drag = null; start = null;
        return;
      }
      if (pts.size > 2) return;
      const r = el.getBoundingClientRect(), now = clamp(this.position() || 0, 0, this.duration || 0);
      start = { id: e.pointerId, x: e.clientX, pos: now, moved: false, tapAt: now + (e.clientX - r.left - r.width / 2) / this.px, cx: e.clientX, flag: null, off: 0 };
      const which = flagNear(e.clientX - r.left - r.width / 2, now);
      ungrow();
      if (which) {
        const st = start;
        // On press: the waveform holds still first (the song plays on; otherwise the marker would slip from under the finger) and the marker starts to grow; released / moved away too soon, everything carries on as before
        this.peekAt = now; this.grow = { which, t0: performance.now() }; this.last = -1; this._kick();
        // Pressed on the small square at the top (in the scale strip): it is the handle, no 0.4 s wait, dragging moves it at once.
        // If dragging before the hold completed were treated as dragging the waveform, release would jump past the out point and the loop would switch itself off, which looks like "the loop stopped responding"
        st.badge = e.clientY - r.top <= RULER + 12 ? which : null;
        hold = setTimeout(() => { if (!st.moved) engage(st, which); else ungrow(); }, FLAG_HOLD);
      }
    });
    el.addEventListener("contextmenu", (e) => e.preventDefault());      // a long press on Android opens the system menu
    el.addEventListener("pointermove", (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, e.clientX);
      if (pinch && pts.size >= 2) {
        const xs = [...pts.values()];
        this.px = clamp(pinch.px * (Math.max(20, Math.abs(xs[0] - xs[1])) / pinch.d), PX_MIN, PX_MAX);
        this.last = -1; this._kick();
        return;
      }
      if (!start || e.pointerId !== start.id) return;
      start.cx = e.clientX;
      if (start.flag) {
        const r = el.getBoundingClientRect();
        this.onflag.move(start.flag, start.pos + (e.clientX - r.left - r.width / 2) / this.px + start.off);
        this.last = -1; this._kick();
        return;
      }
      const dx = e.clientX - start.x;
      if (!start.moved && Math.abs(dx) < TAP_SLOP) return;
      if (!start.moved && start.badge && engage(start, start.badge)) return;
      ungrow();
      start.moved = true;
      this.drag = { pos: clamp(start.pos - dx / this.px, 0, this.duration || 0) };
      this._kick();
    });
    el.addEventListener("pointerup", (e) => end(e, true));
    el.addEventListener("pointercancel", (e) => end(e, false));
    document.addEventListener("visibilitychange", () => { if (document.hidden) for (const id of [...pts.keys()]) end({ pointerId: id }, false); });      // left the app with a finger down
    // mouse wheel / trackpad: horizontal swipe = move (jumps on release), with Ctrl (trackpad pinch) = zoom
    let wheelTimer = 0;
    el.addEventListener("wheel", (e) => {
      if (!(this.duration > 0)) return;
      e.preventDefault();
      if (e.ctrlKey) { this.px = clamp(this.px * Math.exp(-e.deltaY * 0.01), PX_MIN, PX_MAX); this.last = -1; this._kick(); return; }
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      const base = this.drag ? this.drag.pos : clamp(this.position() || 0, 0, this.duration);
      this.drag = { pos: clamp(base + d / this.px, 0, this.duration) };
      this._kick();
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => { const d2 = this.drag; this.drag = null; this.last = -1; if (d2 && this.onseek) this.onseek(d2.pos); }, 180);
    }, { passive: false });
    el.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (!(this.duration > 0)) return;
      e.preventDefault(); e.stopPropagation();
      const step = (e.shiftKey ? 5 : 1) * (e.key === "ArrowLeft" ? -1 : 1);
      if (this.onseek) this.onseek(clamp((this.position() || 0) + step, 0, this.duration));
    });
  }
}
