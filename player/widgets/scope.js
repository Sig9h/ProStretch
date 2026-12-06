// scope.js — the scrolling waveform: how loud the sound being played is, drawn as a row of evenly spaced rounded bars, new ones entering from the right and scrolling left.
// The colour is its own red (--scope-core in styles/tokens.css, not the tint): most solid at the centre line, fading towards the top and bottom.
//   · after a seek (jump): the whole row scrolls quickly left by a stretch, and the gap fills from the new position; you can see "it jumped";
//   · metronome on (mark): a small dot under the bar on every beat, a larger one on the first beat of a bar;
//   · each frame is driven by the caller's requestAnimationFrame (in sync with the screen refresh); with the page in the background the caller does not call and nothing happens here.
//
// It draws the player's final output (after tempo, pitch and EQ), not the raw data in the file, so it does not depend on the song's length:
// memory holds only the hundred or so bars visible on screen, and a mix several hours long costs the same.
//
// Each bar is the loudness (RMS) over a fixed short time (SLICE seconds). Two things make it "scroll steadily":
//   · a bar's height is fixed the moment it is created, and afterwards it only moves left without changing; the whole row never scales up and down together (scaling everything by the recent peak
//     would shrink the whole row whenever a big peak arrived, which looks twitchy);
//   · the "reference loudness" used to convert heights changes slowly (seconds) and only affects newly created bars.
//   The rightmost bar being created grows gradually, and the whole row moves left smoothly by "how much of this slice has passed", rather than jumping bar by bar.
//
//   const scope = new ScrollWave(canvas);
//   each frame: scope.frame(analyser (time domain, window ≥ 4096), sound-card clock (seconds), playing or not, { top })
//   song change: scope.reset()
import { DARK } from "../platform/theme.js";
const SLICE = 0.05;                        // seconds per bar
const BAR = 3.5, GAP = 2.5;                // bar thickness, gap (CSS pixels)
const MAX_BARS = 160;
const MAX_WIDTH = 720, WIDE_PART = 0.85, PHONE_WIDTH = 400;    // not full width on wide screens: at most this wide (full width on phones)
const MAX_HALF = 84;                       // half-height of the tallest bar (CSS pixels)
const DOT_DROP = 9;                       // how far below the tallest bar the beat dots sit (CSS pixels)
const JUMP_BARS = 18;                      // bars left empty and scrolled past after a seek
const SILENT = 0.003;                      // RMS below this counts as silence (about −50 dB)
const REF_FLOOR = 0.05;                    // the reference loudness is never below this (very quiet passages are not blown up)

export class ScrollWave {
  constructor(canvas, glowCanvas = null) {
    this.canvas = canvas; this.g = canvas.getContext("2d");
    this.glow = glowCanvas; this.gg = glowCanvas ? glowCanvas.getContext("2d") : null;
    this.bars = new Float32Array(MAX_BARS); this.head = 0; this.count = 0;      // ring buffer: each bar's height (0..1), head = where the next bar is written
    this.marks = new Uint8Array(MAX_BARS); this.pending = 0;                    // beat marks under each bar: 0 none, 1 a beat, 2 the first beat of a bar
    this.slide = 0; this.lastFrame = 0;                                         // how many pixels are still to scroll left after a jump
    this.sum = 0; this.n = 0;                                                   // the bar being created: sum of squares, sample count
    this.ref = 0.2;                                                             // reference loudness (following slowly)
    this.lastClock = null; this.buf = null; this.colors = null;
    DARK.addEventListener("change", () => { this.colors = null; });
  }
  /** song change: clear the bars that scrolled past and start empty */
  reset() { this.bars.fill(0); this.marks.fill(0); this.pending = 0; this.slide = 0; this.head = 0; this.count = 0; this.sum = 0; this.n = 0; this.lastClock = null; this.ref = 0.2; }
  /** seeked: insert an empty stretch and scroll the whole row quickly left */
  jump() {
    const gap = Math.min(JUMP_BARS, Math.max(0, this.count));
    for (let i = 0; i < gap; i++) { this.bars[this.head] = 0; this.marks[this.head] = 0; this.head = (this.head + 1) % MAX_BARS; if (this.count < MAX_BARS) this.count++; }
    this.slide += gap * (BAR + GAP);
    this.sum = 0; this.n = 0; this.lastClock = null; this.pending = 0;
  }
  /** this moment is a beat (accent = the first beat of a bar): recorded on the bar being created */
  mark(accent) { this.pending = Math.max(this.pending, accent ? 2 : 1); }
  _colors() {
    if (!this.colors) {
      const cs = getComputedStyle(this.canvas), v = (k, d) => cs.getPropertyValue(k).trim() || d;
      this.colors = { core: v("--scope-core", "#ff2d55"), edge: v("--scope-edge", "rgba(255, 45, 85, .25)"), dot: v("--scope-dot", v("--label2", "#888")) };
    }
    return this.colors;
  }
  /** RMS → bar height (0..1), using the current reference loudness */
  _height(rms) { return Math.min(1, Math.pow(rms / (Math.max(this.ref, REF_FLOOR) * 1.6), 0.8)); }
  /** add the newly played sound: create a bar once a slice is complete */
  _feed(analyser, clock) {
    if (this.lastClock == null) { this.lastClock = clock; return; }
    const size = analyser.fftSize, rate = analyser.context.sampleRate, per = Math.round(rate * SLICE);
    if (!this.buf || this.buf.length !== size) this.buf = new Float32Array(size);
    let fresh = Math.round((clock - this.lastClock) * rate);
    this.lastClock = clock;
    if (fresh <= 0) return;
    if (fresh > size) fresh = size;                       // stalled for a long time: only the latest window can be joined
    analyser.getFloatTimeDomainData(this.buf);
    for (let i = size - fresh; i < size; i++) {
      const v = this.buf[i];
      this.sum += v * v;
      if (++this.n >= per) {
        const rms = Math.sqrt(this.sum / this.n);
        // reference loudness: catches up in 1.5 s going up, takes 8 s coming down; only affects bars created afterwards
        this.ref += (rms - this.ref) * (1 - Math.exp(-SLICE / (rms > this.ref ? 1.5 : 8)));
        this.bars[this.head] = this._height(rms);
        this.marks[this.head] = rms > SILENT ? this.pending : 0;       // no beat marks where there is no sound (silence at the start of a song, gaps between sections)
        if (this.marks[this.head] && this.onmark) this.onmark();        // a dot was actually drawn (the metronome waits for the first dot before clicking, see held in metronome.js)
        this.pending = 0;
        this.head = (this.head + 1) % MAX_BARS; if (this.count < MAX_BARS) this.count++;
        this.sum = 0; this.n = 0;
      }
    }
  }
  frame(analyser, clock, playing, { top = 0 } = {}) {
    const c = this.canvas, g = this.g, w = c.clientWidth, h = c.clientHeight;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    if (w < 40 || h < 20) return;
    if (analyser && playing) this._feed(analyser, clock);
    else this.lastClock = null;                           // paused: stay put; continue from that moment when playing again

    const area = Math.max(10, h - top), mid = top + area / 2;
    const stage = Math.min(w, Math.max(PHONE_WIDTH, Math.min(MAX_WIDTH, WIDE_PART * w)));
    const left = (w - stage) / 2, right = left + stage, pitch = BAR + GAP;
    // room is always left under the row for the beat dots (DOT_DROP below the bars plus the dot itself), so they are never cut off by the canvas edge
    const half = Math.max(8, Math.min((area / 2) * 0.9, area / 2 - DOT_DROP - 4, MAX_HALF));
    const per = analyser ? Math.round(analyser.context.sampleRate * SLICE) : 1;
    const prog = Math.min(1, this.n / per);                // how much of the bar being created has passed
    const shown = Math.min(this.count, Math.ceil(stage / pitch) + 1);
    const { core, edge, dot } = this._colors();
    // the stretch after a jump: scrolls past quickly (each frame covers part of what is left, done in about 0.15 s)
    const nowMs = performance.now(), fdt = this.lastFrame ? Math.min(0.1, (nowMs - this.lastFrame) / 1000) : 0.016;
    this.lastFrame = nowMs;
    if (this.slide > 0.3) this.slide *= Math.exp(-fdt / 0.06); else this.slide = 0;
    const round = typeof g.roundRect === "function";
    g.beginPath();
    const bar = (x, v) => {
      const hh = Math.max(BAR / 2, v * half);              // leave a round dot even where there is no sound
      if (round) g.roundRect(x, mid - hh, BAR, hh * 2, BAR / 2); else g.rect(x, mid - hh, BAR, hh * 2);
    };
    // rightmost: the bar being created (growing with the sound collected so far)
    const x0 = right - BAR - prog * pitch + pitch + this.slide;
    const dots = [];
    if (this.n > 0) bar(x0, this._height(Math.sqrt(this.sum / this.n)) * Math.min(1, prog * 2.5));
    // to the left: the finished ones, newest on the right
    for (let k = 0; k < shown; k++) {
      const x = x0 - (k + 1) * pitch;
      if (x + BAR < left) break;
      const idx = (this.head - 1 - k + MAX_BARS * 2) % MAX_BARS;
      bar(x, this.bars[idx]);
      if (this.marks[idx]) dots.push(x + BAR / 2, this.marks[idx]);
    }
    // the most solid red at the centre line, fading towards the top and bottom
    const grad = g.createLinearGradient(0, mid - half, 0, mid + half);
    grad.addColorStop(0, edge); grad.addColorStop(0.5, core); grad.addColorStop(1, edge);
    g.fillStyle = grad;
    g.fill();
    // beat marks: below the row
    if (dots.length) {
      g.beginPath();
      for (let i = 0; i < dots.length; i += 2) { const r = dots[i + 1] === 2 ? 2.6 : 1.6; g.moveTo(dots[i] + r, mid + half + DOT_DROP); g.arc(dots[i], mid + half + DOT_DROP, r, 0, Math.PI * 2); }
      g.fillStyle = dot;
      g.fill();
    }
    // the left (oldest) side fades out, the right side has a slight taper
    g.globalCompositeOperation = "destination-in";
    const fade = g.createLinearGradient(left, 0, right, 0);
    fade.addColorStop(0, "rgba(0,0,0,0)"); fade.addColorStop(0.22, "rgba(0,0,0,.9)"); fade.addColorStop(0.96, "rgba(0,0,0,1)"); fade.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = fade;
    g.fillRect(0, 0, w, h);
    g.globalCompositeOperation = "source-over";
    if (this.gg) {
      const gw = Math.max(1, Math.round(w / 2)), gh = Math.max(1, Math.round(h / 2));
      if (this.glow.width !== gw || this.glow.height !== gh) { this.glow.width = gw; this.glow.height = gh; }
      this.gg.clearRect(0, 0, gw, gh);
      this.gg.drawImage(c, 0, 0, gw, gh);
    }
  }
}
