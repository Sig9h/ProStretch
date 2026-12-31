// now-bar.js — the top bar and the text in the playback area: the title playing, cover, time, BPM badge, status messages, the waveform progress bar.
// Other classes are reached as this.xxx (see part.js); start-up work goes in boot…, called in order by app.js.
import { DARK } from "../platform/theme.js";
import { WaveBar } from "../widgets/wave.js";
import { flipText } from "../widgets/tune-meter.js";
import { t as tr } from "../platform/i18n.js";
import { $ } from "./dom.js";
import { effectiveBpm, coverColors, ambientTone, fmtTime } from "../core.js";
import { Part } from "./part.js";

// The set of colours without a cover (four corners + base), also squeezed into the current mode's range.
// Dark: the theme colours (indigo, sky blue, purple, pink). Light: no pink, since pale pink lightened blends with the grey base into a dirty pink; cool colours from the light wave's (teal) family instead: periwinkle, sky blue, lavender, aqua
const AMBIENT_DEFAULT = [[94, 92, 230], [50, 173, 230], [120, 96, 235], [255, 80, 130], [112, 116, 205]];
const AMBIENT_DEFAULT_LIGHT = [[110, 108, 235], [60, 180, 235], [140, 120, 240], [70, 195, 225], [120, 130, 220]];

export class NowBar extends Part {
  #wave;
  nowDir = 0;                     // which way this song change slides (set by playTrack; cleared after one use)
  showToken = 0;                  // incremented by every animated song change and by clearNow: an older slide-in that lands late is dropped
  fitTimer = 0;
  spokenSec = -1;                 // the whole second the progress bar's screen-reader text was last written for
  paletteCache = new Map();
  ambientNow = null;
  ambientToken = 0;
  ambientTop = null;

  // readable but not writable by other pieces (changes only through this class's methods)
  get wave() { return this.#wave; }
  boot() {
    DARK.addEventListener?.("change", () => this.setAmbient(this.ambientNow, true));      // light / dark switched: recolour the same cover for the new mode
    this.setAmbient("");
    window.addEventListener("resize", () => { clearTimeout(this.fitTimer); this.fitTimer = setTimeout(this.fitTitle, 200); });
    $("titleText").addEventListener("animationiteration", () => { if (!this.playback.wantPlaying && !this.player.playing) $("title").classList.add("rest"); });
    this.#wave = new WaveBar({ onseek: (f) => this.playback.seekTo(f * this.player.duration) });
    this.#wave.mount($("scrubber"));                           // waveform bar + loupe (the loupe is a sibling so it can stick out of the frame)
    this.#wave.onpreview = (f) => { if (f != null && this.player.length) this.setTimeText(`${fmtTime(f * this.player.duration)} / ${fmtTime(this.player.duration)}`); };
  }
  /**
   * Switch the top bar to this song. Right after a song change (nowDir ≠ 0) it animates: the old cover and title slide out to one side and fade, the new ones slide in from the other.
   * Not in the background: browsers hold animations still there, and the change would wait for the page to be looked at again.
   * fresh = false: the same song, only what is known about it changed (tags read, BPM measured): the text and cover are refreshed, the time and progress stay where they are
   */
  showNow(t, fresh = true) {
    queueMicrotask(() => this.sheets.renderFormantMode());      // the formant's "basic / advanced" follows the song playing
    const dir = this.nowDir; this.nowDir = 0;
    document.title = `${t.title} · ProStretch`;                  // not after the animation: the title is what shows of a background tab
    const parts = [$("cover"), document.querySelector(".now"), $("bpmBadge")];
    const still = !dir || document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches || typeof parts[0].animate !== "function";
    if (still) { this.fillNow(t, fresh); return; }
    const dx = 34 * dir, token = ++this.showToken;
    const out = parts.map((el) => el.animate([{ transform: "none", opacity: 1 }, { transform: `translateX(${-dx}px)`, opacity: 0 }], { duration: 140, easing: "cubic-bezier(.4, 0, 1, 1)", fill: "forwards" }));
    const land = () => {
      for (const a of out) a.cancel();
      if (token !== this.showToken) return;
      this.fillNow(t, fresh);
      parts.forEach((el, i) => el.animate([{ transform: `translateX(${dx}px)`, opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 460, delay: i * 30, easing: "cubic-bezier(.2, 1.25, .35, 1)", fill: "backwards" }));
    };
    out[0].finished.then(land, land);
  }
  fillNow(t, fresh) { this.loader.prof("fillNow", () => this.fillNowNow(t, fresh)); }
  fillNowNow(t, fresh) {
    const title = $("titleText"), same = !fresh && !title.classList.contains("idle") && title.textContent === t.title;
    title.classList.remove("idle");                        // the title is user content and is not translated (only "Not Playing" and the like are)
    if (!same) { title.textContent = t.title; this.loader.prof("fitTitle", () => this.fitTitle()); }      // an unchanged title keeps scrolling where it is
    $("artist").textContent = t.artist || t.dir || "";
    const cover = $("cover");
    cover.style.backgroundImage = t.thumb ? `url("${t.thumb}")` : "";     // empty = the default cover in the style sheet
    // the page background: this song's cover heavily blurred; without a cover, a gradient of the theme colours (the style sheet's default)
    // for songs whose cover has not been read yet (tags read in the background), leave the background alone: once read, blend straight from the previous song's colours to this one's;
    // otherwise it would switch to the "no cover" default and away again right after, looking like a flash
    if (t.thumb || t.meta) this.loader.prof("setAmbient", () => this.setAmbient(t.thumb || ""));
    if (fresh) this.updateTime(0);
  }
  /** no song playing any more (a new batch of songs): top bar, BPM, progress bar and background all return to "Not Playing" */
  clearNow() {
    this.showToken++;
    $("titleText").classList.add("idle"); $("titleText").textContent = "Not Playing"; this.fitTitle();
    $("artist").textContent = ""; $("cover").style.backgroundImage = "";
    this.setAmbient("");
    document.title = "ProStretch";
    $("time").textContent = "0:00 / 0:00";
    this.#wave.setLoading(false); this.#wave.setPeaks(null); this.#wave.setProgress(0);
    this.detailView.detailTrack(null);
    this.spectrum.resetScope();
    this.updateBpmBadge();
  }
  /** the colours of a cover (its four corners and the whole image, see coverColors in core.js), remembered per cover */
  async coverPalette(thumb) {
    if (this.paletteCache.has(thumb)) return this.paletteCache.get(thumb);
    const img = new Image();
    img.src = thumb;
    await img.decode();
    const N = 16, cv = document.createElement("canvas");
    cv.width = cv.height = N;
    const g = cv.getContext("2d", { willReadFrequently: true });
    g.imageSmoothingQuality = "high";
    g.drawImage(img, 0, 0, N, N);
    const cols = coverColors(g.getImageData(0, 0, N, N).data, N);
    this.paletteCache.set(thumb, cols);
    if (this.paletteCache.size > 48) this.paletteCache.delete(this.paletteCache.keys().next().value);
    return cols;
  }
  /**
   * The page background follows this cover, but the cover is not smeared on directly: only the colours of its four corners and the whole image are taken,
   * their lightness and saturation squeezed into the range the current mode (light / dark) should have (ambientTone in core.js), then laid out as a few soft gradient blobs.
   * So no cover is ever glaring, swallows the text, or clashes with the controls; text follows the mode and is always readable.
   * Two layers take turns: the new one fades in, the old one fades out (nothing changes for the same cover). No cover = AMBIENT_DEFAULT above (light mode uses the _LIGHT set).
   * DARK says whether it is dark now (the Appearance setting, auto = follow the system), see theme.js
   */
  async setAmbient(thumb, force = false) {
    if (thumb === this.ambientNow && !force) return;
    this.ambientNow = thumb;
    const token = ++this.ambientToken;
    let cols = null;
    if (thumb) {
      try { cols = await this.coverPalette(thumb); } catch { cols = null; }
      if (token !== this.ambientToken) return;                              // the song changed again while picking colours
    }
    const light = !DARK.matches, box = $("ambient").parentNode;
    cols ||= light ? AMBIENT_DEFAULT_LIGHT : AMBIENT_DEFAULT;
    // pick a layer to paint: the bottom one (already covered by the one above), unless it is the topmost now. Paint the colours, move it to the top, fade it in
    const layers = [...box.querySelectorAll(".ambient-img")], el = layers.find((x) => x !== this.ambientTop) || layers[0];
    el.classList.remove("live", "on");                                 // first back to fully transparent (no transition)
    this.loader.prof("ambientVars", () => cols.forEach((c, i) => el.style.setProperty(`--amb${i}`, `rgb(${ambientTone(c, light).join(" ")})`)));
    box.appendChild(el);                                               // later in the document paints on top (the text-covering layer is ::after, always on top)
    if (!this.ambientTop) el.classList.add("on");                           // the first time (page just opened): straight to this set of colours
    else { void el.offsetWidth; el.classList.add("live", "on"); }      // every later change fades in
    this.ambientTop = el;
  }
  /**
   * A title wider than the top bar: scroll it slowly across and back (pausing at both ends); if it fits, it stays still.
   * When paused, it finishes the current pass and stops at the start (never mid-way, so the text is not cut off); it carries on when playing again.
   * scrolling constantly would make the top bar's glass recompute its refraction and blur every frame
   */
  fitTitle() {
    const box = $("title"), text = $("titleText");
    box.classList.remove("marquee", "rest");
    const over = text.scrollWidth - box.clientWidth;
    if (over <= 4) return;
    box.style.setProperty("--shift", `${-(over + 14)}px`);
    box.style.setProperty("--dur", `${Math.max(7, 5 + over / 18).toFixed(1)}s`);
    void box.offsetWidth;                                   // restart the animation on song change
    box.classList.add("marquee");
  }
  updateTime(sec) {
    if (!this.loader.current) { this.setTimeText("0:00 / 0:00"); this.#wave.setProgress(0); return; }      // after a new batch of songs, late progress of the previous song from the playback thread does not count
    const dur = this.player.duration || (this.loader.current && this.loader.current.duration) || 0;
    if (!this.#wave.dragging) this.setTimeText(`${fmtTime(sec)} / ${fmtTime(dur)}`);
    this.#wave.setProgress(dur ? sec / dur : 0);
    // screen readers: the progress bar reads as "1 minute 23 seconds of 4 minutes 3 seconds" (not a percentage); only updated when the whole second changes, so it is not read constantly
    const whole = Math.floor(sec);
    if (whole !== this.spokenSec) { this.spokenSec = whole; this.#wave.el.setAttribute("aria-valuetext", this.spokenTime(sec, dur)); }
  }
  /** the time text is only written when it changes (progress arrives twenty-odd times a second but the text changes once a second; every write makes the top bar's glass recompute) */
  setTimeText(text) { const el = $("time"); if (el.textContent !== text) el.textContent = text; }
  spokenTime(sec, dur) { return `${Math.floor(sec / 60)} min ${Math.floor(sec % 60)} s of ${Math.floor(dur / 60)} min ${Math.floor(dur % 60)} s`; }
  updateBpmBadge() {
    const el = $("bpmBadge");
    if (!this.loader.current) { el.innerHTML = ""; return; }
    const eff = effectiveBpm(this.loader.current, this.settings);
    const parts = [];
    if (this.loader.current.bpm && Math.abs(eff - this.loader.current.bpm) > 0.05) parts.push(`original ${this.fmt1(this.loader.current.bpm)}`);
    const meter = (this.beats.beatOf(this.loader.current).per || this.beats.ana(this.loader.current).beatsPerBar || 4);
    if (meter !== 4) parts.push(`${meter}/4 time`);                    // not the common 4/4: write it out (detected, or changed by hand in the metronome)
    // tempo and pitch are not repeated here (the dock's knobs show them); only when it differs from the original tempo is the original BPM written
    const html = eff ? `<b>${this.fmt1(eff)}<small>BPM</small></b><div>${parts.join(" · ")}</div>`
      : `<b>— <small>BPM</small></b><div>${this.beats.noBpm(this.loader.current) ? "Not detected" : "Measuring"}</div>`;
    // the number in its own cell, flipping by character when it changes (flipText); the rest (unit, "orig. 128") is swapped normally
    const num = eff ? this.badgeNum(eff) : "—", rest = html.replace(/^<b>[^<]*/, "");
    if (!el.querySelector(".bb-num") || el._rest !== rest) {
      el.innerHTML = html.replace(/^<b>[^<]*/, '<b><span class="bb-num"></span>') + '<span class="sr-only"></span>'; el._rest = rest;
      for (const c of el.children) if (!c.classList.contains("sr-only")) c.setAttribute("aria-hidden", "true");      // the flipping number is one character per cell: screen readers read the sentence below instead
    }
    flipText(el.querySelector(".bb-num"), num);
    el.querySelector(".sr-only").textContent = [eff ? `${this.fmt1(eff)} BPM` : `BPM ${tr(this.beats.noBpm(this.loader.current) ? "Not detected" : "Measuring")}`, ...parts.map((x) => tr(x))].join(", ");
  }
  fmt1(x) { return Math.abs(x - Math.round(x)) < 0.05 ? String(Math.round(x)) : x.toFixed(1); }
  /**
   * The flipping number on the badge: always "integer part + decimal point + one decimal". For integers (128) the point and that digit become blanks of the same width
   * (U+2008 is as wide as a point, U+2007 as wide as a digit): the positions stay, so with 128 ↔ 128.5 "BPM" does not move and digits flip aligned by place
   * (without the placeholders "42" ↔ "40.5" have different lengths; paired right-aligned, the old "42" would flip onto the ".5" cells and pile up with the new one)
   */
  badgeNum(x) { return Math.abs(x - Math.round(x)) < 0.05 ? `${Math.round(x)}\u2008\u2007` : x.toFixed(1); }
  setStatus(msg, warn = false) { const el = $("status"); el.textContent = msg; el.classList.toggle("warn", !!warn); }
  updatePlayIcon() {
    const on = this.playback.wantPlaying || this.player.playing;
    $("playIcon").setAttribute("d", on ? "M7 5h3.4v14H7zM13.6 5H17v14h-3.4z" : "M7.5 4.8v14.4L19.2 12z");
    $("play").setAttribute("aria-label", on ? "Pause" : "Play");
    document.body.classList.toggle("paused", !on);              // the bouncing bars on the cover stop
    if (on) { $("title").classList.remove("rest"); this.spectrum.wakeSpectrum(); }   // the title keeps scrolling; the spectrum area goes back to drawing every frame
  }
  /** which way the next song change slides (next = 1, previous = -1, none = 0): Playback says so on a song change, showNow clears it after one use */
  slideFrom(dir) { this.nowDir = dir; }
  // a few things about the waveform progress bar (this.wave) for other pieces
  /** the placeholder sweep: on / off (while there is no waveform yet) */
  waveLoading(on) { this.#wave.setLoading(on); }
  /** switch to this waveform (ready = how much is computed, 0–1; omitted = all of it) */
  wavePeaks(...args) { this.#wave.setPeaks(...args); }
  waveProgress(f) { this.#wave.setProgress(f); }
  /** mark the loop section on the progress bar */
  waveLoop(...args) { this.#wave.setLoop(...args); }
}

NowBar.uses = ["beats","detailView","loader","playback","sheets","spectrum"];
NowBar.shares = ["player","settings"];
