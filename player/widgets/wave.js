// wave.js — the waveform progress bar (in the playback area, between the spectrum and the play button), framed by a liquid-glass rounded rectangle (added by glass.js).
// The played part on the left is the tint colour, the unplayed part on the right a secondary grey.
//
// Interaction: tap to jump there; press and hold for a loupe (like the iOS text magnifier) pressed onto the track, larger than the frame (sticking out above and below),
// following the finger left and right. The waveform in the lens is magnified both ways (wider, taller bars) and uses the 1024-segment raw waveform, showing detail the full bar cannot.
// The loupe is a sibling of the frame (not inside it): the frame is liquid glass, which the engine sets to overflow: hidden, so inside it could not stick out.
// The vertical line in the middle of the lens is where releasing will jump; the time at the top right changes while dragging. It only jumps on release (no repeated seeks while dragging).
// The loupe appears / disappears with a spring (iOS spring); with the system's "Reduce Motion" on it simply appears. A soft haptic on press.
//
// Loading (setLoading(true), or only part of the waveform has arrived): the waveform received so far on the left, flat on the right; a white light at the boundary
// moves along as the waveform arrives, as if the light were drawing the waveform out (setPeaks(peaks, ready): ready = the fraction of the song received).
// A dimmer light also runs over the part already received: from the far left to the boundary, where it vanishes, then after a pause again from the far left, showing it is still loading.
// Nothing received yet: the light waits at the far left (pulsing). Songs that arrive all at once (ordinary songs): the light sweeps once from left to right, drawing the waveform out.
// Once complete, the light reaches the right end and fades. With the system's "Reduce Motion" on: no light, the bars appear in place.
//
//   const w = new WaveBar({ onseek: (frac) => … });
//   w.mount(host);  w.setPeaks(peaks);  w.setProgress(0.3);
import { DARK } from "../platform/theme.js";
import { barsFromPeaks } from "../core.js";
import { haptic, valueHaptic } from "../platform/haptics.js";

const BAR_W = 2.5, GAP = 1.5;          // bar width / gap (CSS pixels), about as dense as the waveform in the system Voice Memos app
const ZOOM = 2.6;                      // horizontal magnification in the loupe (data)
const VZOOM = 2.1;                     // vertical magnification: bars in the lens are this many times taller than on the track (up to the lens edge)
const LENS_BAR = 4, LENS_GAP = 2.4;    // bars in the lens are wider (they look magnified), while each covers less data (more detail)
const IDLE = 0.12;                     // bars without waveform yet: placeholder height
const FOLLOW = 170;                    // time constant (ms) for the light catching up with "how far it has arrived"; when the whole song arrives at once, one sweep takes about 0.8 s
const MIN_SPEED = 0.00035;             // the light moves at least this fraction of the full length per ms (so it does not keep slowing as it nears the end)
const LIGHT_W = 0.03;                  // width of the light (Gaussian σ, as a fraction of the whole bar)
const BOUNCE_SPEED = 0.0009;           // the left light: this fraction of the full length per ms (one sweep of the bar in about 1.1 s)
const BOUNCE_REST = 700;               // how long it pauses (ms) after reaching the boundary before starting again from the far left
const BOUNCE_GAIN = 0.45;              // it is dimmer than the boundary light (its brightest is this fraction of that light)
const BOUNCE_W = 0.08;                 // also wider and softer (Gaussian σ, as a fraction of the whole bar)
const BOUNCE_MIN = 0.06;               // if less than this fraction of the length has arrived there is no room to run, so it is not drawn
const FADE = 220;                      // time constant (ms) for the light appearing / fading
const GROW = 110;                      // time constant (ms) for bars growing into place
const calm = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

export class WaveBar {
  constructor({ onseek = null } = {}) {
    this.onseek = onseek;
    this.onpreview = null;
    this.peaks = null; this.progress = 0; this.preview = null; this.colors = null;
    this.ready = 0; this.loading = false;       // fraction of the waveform received; whether it is still loading
    this.shown = null;                          // how tall each bar is drawn right now (for the animation)
    this.raf = 0; this.last = 0;                // animation: frame callback, time of the previous frame
    this.front = 0; this.glow = 0;              // where the light is now (fraction of the song) and how bright (0..1)
    this.bounce = 0; this.brest = 0; this.bglow = 0;     // the left light: where it is, how long it still pauses (ms), how bright
    this.el = document.createElement("div");
    this.el.className = "wave";
    this.el.setAttribute("role", "slider");
    this.el.setAttribute("aria-label", "Playback position");
    this.el.setAttribute("aria-valuemin", "0");
    this.el.setAttribute("aria-valuemax", "100");
    this.el.tabIndex = 0;
    // .ql-content: the glass engine treats it as the content layer (above the refraction layer)
    this.content = document.createElement("div");
    this.content.className = "ql-content wave-inner";
    this.canvas = document.createElement("canvas");
    // The loupe has two layers: the outer .wave-loupe only handles position (following the finger), the inner .loupe-glass is the glass lens.
    // So the pop-up animation can change only the inner piece's size (on iOS, scaling / fading glass hides its content during the animation, see styles/layout.css)
    this.lens = document.createElement("div");
    this.lens.className = "wave-loupe";
    this.lens.setAttribute("aria-hidden", "true");
    this.lensGlass = document.createElement("div");
    this.lensGlass.className = "loupe-glass";
    const lensContent = document.createElement("div");
    lensContent.className = "ql-content";                       // the lens is liquid glass too: the canvas sits in the engine's content layer
    this.lensCanvas = document.createElement("canvas");
    lensContent.appendChild(this.lensCanvas);
    this.lensGlass.appendChild(lensContent);
    this.lens.appendChild(this.lensGlass);
    this.content.append(this.canvas);
    this.el.appendChild(this.content);
    this._bind();
    new ResizeObserver(() => this.draw()).observe(this.canvas);
    DARK.addEventListener("change", () => { this.colors = null; this.draw(); });
  }
  /** put into the host: the waveform frame + loupe (siblings, absolutely positioned, able to stick out of the frame) */
  mount(host) { this.host = host; host.append(this.el, this.lens); }
  /** ready: the fraction of the song's waveform received (when only the start has arrived, the rest stays placeholder). Complete (1) means no longer loading */
  setPeaks(peaks, ready = 1) {
    const was = this.loading;
    this.peaks = peaks; this.ready = peaks ? Math.max(0, Math.min(1, ready)) : 0;
    if (peaks && this.ready >= 1) this.loading = false;
    if (!was && !this.loading) this._still();           // not loaded progressively (switched to a song whose waveform already exists): straight into place
    else this._run();
    this.draw();
  }
  /** start / end "loading". Start: the light goes back to the far left */
  setLoading(on) {
    on = !!on;
    if (on === this.loading) return;
    this.loading = on;
    if (on) { this.front = 0; this.glow = 0; this.bounce = 0; this.brest = 0; this.bglow = 0; this._run(); }
    this.draw();
  }
  _still() { if (this.raf) cancelAnimationFrame(this.raf); this.raf = 0; this.shown = null; this.front = 1; this.glow = 0; this.bglow = 0; }
  _run() {
    if (calm() || typeof requestAnimationFrame !== "function") { this._still(); return; }
    if (this.raf) return;
    const tick = (now) => {
      this.raf = 0;
      const dt = this.last ? Math.min(100, now - this.last) : 16; this.last = now;
      // the light chases "how far it has arrived"
      const goal = this.peaks ? this.ready : 0, gap = goal - this.front;
      if (gap > 0) this.front += Math.min(gap, Math.max(gap * (1 - Math.exp(-dt / FOLLOW)), MIN_SPEED * dt));
      else this.front = goal;
      const arrived = this.front >= goal - 1e-6;
      // brightness: moving, or still waiting for more → lit; nothing received at all → pulsing; everything received and at the end (or loading failed) → fade out
      const want = !arrived || (this.loading && this.peaks) ? 1 : this.loading ? 0.55 + 0.45 * Math.sin(now / 260) : 0;
      this.glow += (want - this.glow) * (1 - Math.exp(-dt / FADE));
      // the left light: runs from the far left to the boundary and vanishes, pauses, then starts from the far left again; fades out once loading is done
      if (this.brest > 0) { this.brest -= dt; if (this.brest <= 0) this.bounce = 0; }
      else { this.bounce += BOUNCE_SPEED * dt; if (this.bounce >= this.front) { this.bounce = this.front; this.brest = BOUNCE_REST; } }
      this.bglow += ((this.loading && this.peaks && this.front >= BOUNCE_MIN ? 1 : 0) - this.bglow) * (1 - Math.exp(-dt / FADE));
      this.ease = 1 - Math.exp(-dt / GROW);
      this.draw();
      this.ease = 0;
      if (this.loading || !arrived || this.glow > 0.02 || this.bglow > 0.02 || !this.settled) this.raf = requestAnimationFrame(tick);
      else { this.last = 0; this.shown = null; this.front = 1; this.glow = 0; this.bglow = 0; this.draw(); }
    };
    this.last = 0;
    this.raf = requestAnimationFrame(tick);
  }
  /** loop range (fraction of the whole bar { a, b, on }; null = none): a background block behind the bars, tint colour when on, grey when off */
  setLoop(loop) { this.loop = loop && loop.b > loop.a ? loop : null; this.draw(); }
  /**
   * Progress changed: the picture only changes when "played bars" gain or lose one, and only then is it redrawn (the playback thread reports progress twenty-odd times a second,
   * and a song has only a few dozen bars; redrawing every time would also make the glass's refraction and blur recompute, even while paused)
   */
  setProgress(frac) {
    this.progress = Math.max(0, Math.min(1, frac || 0));
    if (this.preview != null) return;
    if (this._playedBars(this.progress) === this.drawnBars) { this._aria(this.progress); return; }
    this.draw();
  }
  get dragging() { return this.preview != null; }

  _colors() {
    if (!this.colors) {
      const cs = getComputedStyle(this.el);
      const v = (k, d) => cs.getPropertyValue(k).trim() || d;
      this.colors = { played: v("--wave-played", "#0a84ff"), rest: v("--wave-rest", "rgba(235,235,245,.3)"), lensRest: v("--wave-lens-rest", "rgba(235,235,245,.55)"), head: v("--wave-head", "#fff"), sheen: v("--wave-sheen", "#fff"), halo: v("--wave-halo", "#fff") };
    }
    return this.colors;
  }
  static _fit(c, w, h) {
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const g = c.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    return g;
  }
  static _bar(g, x, mid, w, h) {
    g.beginPath();
    g.roundRect ? g.roundRect(x, mid - h / 2, w, h, w / 2) : g.rect(x, mid - h / 2, w, h);
    g.fill();
  }

  draw() {
    const c = this.canvas, w = c.clientWidth, h = c.clientHeight;
    if (!w || !h) return;
    const g = WaveBar._fit(c, w, h), col = this._colors();
    const n = Math.max(8, Math.floor((w + GAP) / (BAR_W + GAP)));
    const step = w / n;                                                   // bars spread evenly across the whole width
    const bars = this.peaks ? barsFromPeaks(this.peaks, n) : null;
    const frac = this.preview != null ? this.preview : this.progress;
    const split = frac * w, mid = h / 2;
    // how tall each bar is: the waveform where it exists, placeholder where it has not arrived (no waveform, or only the start has arrived)
    const moving = !!this.raf || this.ease > 0;
    const have = bars ? Math.round((moving ? this.front : this.ready) * n + 1e-6) : 0;      // during the animation: the waveform appears as far as the light has gone
    if (moving && (!this.shown || this.shown.length !== n)) { const old = this.shown; this.shown = new Float32Array(n).fill(IDLE); if (old) for (let i = 0; i < n; i++) this.shown[i] = old[Math.min(old.length - 1, Math.floor((i * old.length) / n))]; }
    const glow = moving ? this.glow : 0, sw = LIGHT_W * w, cx = this.front * w;
    // not drawn while pausing; fades in as it starts from the far left (rather than popping up)
    const bglow = moving && !(this.brest > 0) ? this.bglow * BOUNCE_GAIN * Math.min(1, this.bounce / 0.08) : 0, bx = this.bounce * w, bw = BOUNCE_W * w;
    if (this.loop) {
      const x0 = this.loop.a * w, x1 = Math.max(x0 + 2, this.loop.b * w);
      g.globalAlpha = this.loop.on ? 0.2 : 0.14;
      g.fillStyle = this.loop.on ? col.played : col.lensRest;
      g.beginPath(); g.roundRect ? g.roundRect(x0, 1, x1 - x0, h - 2, Math.min(5, (x1 - x0) / 2)) : g.rect(x0, 1, x1 - x0, h - 2); g.fill();
      g.globalAlpha = 1;
    }
    let settled = true;
    const lit = [];
    for (let i = 0; i < n; i++) {
      const x = i * step + (step - BAR_W) / 2, loaded = i < have;
      const target = loaded ? bars[i] : IDLE;
      let v = target;
      if (moving) {
        const cur = this.shown[i] + (target - this.shown[i]) * (this.ease || 0);
        if (Math.abs(target - cur) > 0.004) settled = false;
        v = this.shown[i] = Math.abs(target - cur) > 0.004 ? cur : target;
      }
      const bh = Math.max(2, v * (h - 2) * 0.86);
      g.fillStyle = x + BAR_W / 2 <= split ? col.played : col.rest;
      WaveBar._bar(g, x, mid, BAR_W, bh);
      let k = glow > 0.01 ? glow * Math.exp(-(((x + BAR_W / 2 - cx) / sw) ** 2)) : 0;
      const kf = k;
      if (bglow > 0.01 && loaded) k = Math.max(k, bglow * Math.exp(-(((x + BAR_W / 2 - bx) / bw) ** 2)));
      if (k > 0.01) lit.push(x, bh + 3 * kf, k);            // only the light at the boundary makes the bars swell a little
    }
    // light: lit bars turn white, with a glow around them
    if (lit.length) {
      g.save();
      g.fillStyle = col.sheen; g.shadowColor = col.halo; g.shadowBlur = 9;
      for (let j = 0; j < lit.length; j += 3) { g.globalAlpha = lit[j + 2]; WaveBar._bar(g, lit[j], mid, BAR_W, lit[j + 1]); }
      g.restore();
    }
    this.settled = settled;
    this.drawnBars = this.preview != null ? -1 : this._playedBars(frac);    // while dragging a preview is drawn: always redraw after release
    if (this.preview != null) this._drawLens(frac);
    this._aria(frac);
  }
  /** at the current width, how many bars count as "played" (the same test as the colouring in draw: the bar's centre is left of the progress) */
  _playedBars(frac) {
    const w = this.canvas.clientWidth;
    if (!w) return -1;
    const n = Math.max(8, Math.floor((w + GAP) / (BAR_W + GAP))), step = w / n, split = frac * w;
    let k = 0;
    while (k < n && k * step + (step - BAR_W) / 2 + BAR_W / 2 <= split) k++;
    return k;
  }
  _aria(frac) {
    const v = String(Math.round(frac * 100));
    if (v !== this.ariaNow) { this.ariaNow = v; this.el.setAttribute("aria-valuenow", v); }
  }

  /** loupe: follows the finger (sticking out of the frame a little at most at both ends); the lens shows the magnified waveform around frac */
  _drawLens(frac) {
    const host = this.host || this.el.parentElement;
    const lw = this.lens.offsetWidth, lh = this.lens.offsetHeight;
    if (!host || !lw || !lh) return;
    const cr = this.canvas.getBoundingClientRect(), hr = host.getBoundingClientRect();
    const trackW = cr.width, trackH = cr.height;
    const fingerX = cr.left - hr.left + frac * trackW;                    // relative to the host
    const left = Math.max(-10, Math.min(hr.width - lw + 10, fingerX - lw / 2));
    this.lens.style.translate = `${left}px 0`;
    const center = fingerX - left;                                        // the "finger position" inside the lens
    const g = WaveBar._fit(this.lensCanvas, lw, lh), col = this._colors();
    const mid = lh / 2, span = 1 / (trackW * ZOOM);                       // how much each lens pixel covers (as a fraction of the song)
    const P = this.peaks, len = P ? P.length : 0;
    const pitch = LENS_BAR + LENS_GAP;
    // bars move with the content (in song coordinates) rather than being fixed to the lens: sliding looks like a real magnifier sweeping over it
    const first = Math.floor((frac - center * span) / (pitch * span)) - 1, last = Math.ceil((frac + (lw - center) * span) / (pitch * span)) + 1;
    for (let k = first; k <= last; k++) {
      const f0 = k * pitch * span, f1 = f0 + pitch * span;
      if (f1 < 0 || f0 > 1) continue;
      const x = center + (f0 - frac) / span;
      let v = 0.12;
      if (len) {
        const a = Math.max(0, Math.floor(f0 * len)), b = Math.min(len, Math.max(a + 1, Math.ceil(f1 * len)));
        v = 0; for (let i = a; i < b; i++) if (P[i] > v) v = P[i];
      }
      g.fillStyle = x + LENS_BAR / 2 <= center ? col.played : col.lensRest;
      WaveBar._bar(g, x, mid, LENS_BAR, Math.min(lh - 12, Math.max(LENS_BAR, v * (trackH - 2) * 0.86 * VZOOM)));
    }
    // the centre: where releasing will jump
    g.save();
    g.shadowColor = col.played; g.shadowBlur = 8;
    g.fillStyle = col.head;
    WaveBar._bar(g, center - 1.25, mid, 2.5, lh - 6);
    g.restore();
  }

  _show(on) {
    this.el.classList.toggle("active", on);
    this.lens.classList.toggle("show", on);
  }

  _bind() {
    const el = this.el;
    // position is computed on the track (the inner part of the frame), excluding the frame's padding
    const frac = (e) => { const r = this.canvas.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); };
    for (const ev of ["click", "dblclick"]) el.addEventListener(ev, (e) => e.stopPropagation());
    el.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      if (e.button > 0) return;                                            // right / middle mouse button: no loupe, no jump
      try { el.setPointerCapture(e.pointerId); } catch { /* some browsers / synthetic events do not support it: dragging out of the frame then loses moves, but tapping still works */ }
      this.preview = frac(e);
      this._show(true);
      this.draw();
      // The lens was fully transparent a moment ago: on iOS anything drawn into it then does not show, leaving just a blur in the lens until the finger moves and it redraws.
      // So after it is shown, draw again a few more times (next frame, 80 ms, 250 ms later)
      const again = () => { if (this.preview != null) this.draw(); };
      requestAnimationFrame(() => requestAnimationFrame(again));
      setTimeout(again, 80); setTimeout(again, 250);
      this.moved = false;
      haptic("soft");                                                      // the loupe pops up: a soft one
      if (this.onpreview) this.onpreview(this.preview);
    });
    el.addEventListener("pointermove", (e) => {
      if (this.preview == null) return;
      const was = this.preview;
      this.preview = frac(e); this.draw();
      if (this.preview !== was) { this.moved = true; valueHaptic(was, this.preview, { tick: 0.05, min: 0, max: 1 }); }      // one every 5% of the song slid past, a rigid one at the ends
      if (this.onpreview) this.onpreview(this.preview);
    });
    // Release: jump here. When released outside the window / screen, some browsers never deliver this pointerup (only dropping pointer capture, or sending a move without buttons afterwards);
    // the loupe would stay stuck at the edge, so all these cases are treated as "released at the last position"
    const finish = (f) => {
      if (this.preview == null) return;
      this.preview = null; this.progress = f;
      this._show(false);
      this.draw();
      if (this.moved) haptic("light");                                      // release after a drag: it landed here (a plain tap does not buzz again)
      if (this.onseek) this.onseek(f);
    };
    el.addEventListener("pointerup", (e) => finish(frac(e)));
    el.addEventListener("lostpointercapture", () => finish(this.preview));
    el.addEventListener("pointermove", (e) => { if (this.preview != null && e.pointerType === "mouse" && e.buttons === 0) finish(this.preview); });
    window.addEventListener("pointerup", () => finish(this.preview));
    window.addEventListener("blur", () => finish(this.preview));
    el.addEventListener("pointercancel", () => { this.preview = null; this._show(false); this.draw(); if (this.onpreview) this.onpreview(null); });
    el.addEventListener("keydown", (e) => {
      const d = { ArrowLeft: -0.02, ArrowRight: 0.02, ArrowDown: -0.02, ArrowUp: 0.02, PageDown: -0.1, PageUp: 0.1 }[e.key];      // up / down keys: screen readers adjusting the slider by swiping up / down also come through here
      if (!d) return;
      e.preventDefault(); e.stopPropagation();
      if (this.onseek) this.onseek(Math.max(0, Math.min(1, this.progress + d)));
    });
  }
}
