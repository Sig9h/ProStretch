// settings-panel.js — the settings panel: opening / closing, paging, every item inside (metronome, EQ, compressor, formant, appearance, language, the analysis options and cache…).
// Other classes are reached as this.xxx (see part.js); start-up work goes in boot…, called in order by app.js.
import { DARK, setThemeMode } from "../platform/theme.js";
import { glassRefracts, freezeGlass, IS_WEBKIT } from "../widgets/glass.js";
import { haptic, setHapticsEnabled } from "../platform/haptics.js";
import { nativeAppearance } from "../platform/native.js";
import { cacheClear } from "../library/library.js";
import { trimNum } from "./number-menu.js";
import { $, focusInto, focusBack } from "./dom.js";
import { compConfig, speedFloor, waveStyleOf } from "../core.js";
import { PRIORITY_AHEAD } from "./app-const.js";
import { Part } from "./part.js";

const QUICK_PULL = 110;
const QUICK_HALF = 0.5;               // how many pixels of drag count as fully pulled out; past how far counts as "open"
// the tempo and pitch page: pitch step size (0.1 / 0.5 / 1 / custom), limits (±12 / ±24)
const STEP_CHOICES = [0.1, 0.5, 1];

export class SettingsPanel extends Part {
  #toolbar;
  #pages;
  toggles = ["formantOn", "vinyl", "fold", "normalize", "metro", "eqOn", "compOn", "tagBpm", "debug", "haptics", "extraSlow"];
  debugCtl = null;                // the debug text while it is shown (see setDebug)
  debugWanted = false;
  resizeTimer = 0;                // the paging height transition (see goPage): its end on iOS / Safari,
  resizeAnim = null;              // and the animation itself elsewhere

  // readable but not writable by other pieces (changes only through this class's methods)
  get toolbar() { return this.#toolbar; }
  get pages() { return this.#pages; }
  boot() {
    // Tapping "Settings": floats up above the toolbar as two separate pieces of glass, all settings on top (scrolling if they do not fit), the formant below. Tap again, tap elsewhere or press Esc to close.
    // Holding "Settings" and dragging up also pulls it out: the panel follows the finger, buzzes past halfway, and on release stays if past halfway or shrinks back otherwise.
    // With the panel open both knobs can still be turned (adjusting pitch and formant together).
    this.quick = $("quick");
    this.menuBtn = $("menuBtn");
    this.#toolbar = document.querySelector(".bottom");
    this.quickSettings = $("quickSettings");
    this.quickScroll = $("pageMain");
    this.#pages = $("pages");
    this.quickScroll.addEventListener("scroll", this.markQuickMore, { passive: true });
    // the panel grows or shrinks (paging, sub-page height transitions, rotation): check again whether it covers the top bar
    new ResizeObserver(() => this.markQuickOverTop()).observe(this.quick);
    $("sideMenu").onclick = () => this.menuBtn.click();           // the settings button when the knobs are on the side
    $("miniFiles").onclick = this.trackList.toggleListMode;      // when the knob row is the slim strip (detail view open, small phones) the third button is still "Files"
    for (const b of document.querySelectorAll("[data-go]")) b.onclick = () => this.goPage(b.dataset.go);
    // licence texts too long to sit in the page (Apache 2.0, ONNX Runtime's third-party notices) are files, fetched the first time their section opens
    for (const d of document.querySelectorAll(".license-file")) d.addEventListener("toggle", () => {
      const pre = d.querySelector("pre[data-src]");
      if (!d.open || !pre || pre.textContent) return;
      fetch(pre.dataset.src).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((text) => { pre.textContent = text; }, () => { pre.textContent = pre.dataset.src; });     // failed: at least show where the file is
    });
    // Swiping right from the left edge goes back to the first settings page (like the iOS back gesture): both pages follow the finger (--swipe 0..1);
    // on release it goes back if past 40% or flicked right fast enough, otherwise it springs back. Only counts when the finger starts in the narrow strip at the card's left edge (the top-left "‹ Settings" still taps as usual)
    {
      const EDGE = 26;
      let sw = null, tween = 0;
      const setSwipe = (p) => this.#pages.style.setProperty("--swipe", Math.max(0, Math.min(1, p)).toFixed(4));
      const finish = (from, to, done) => {                 // finish the remaining distance with ease-out (time proportional to the distance left)
        cancelAnimationFrame(tween);
        const t0 = performance.now(), dur = 90 + 260 * Math.abs(to - from);
        const step = (now) => { const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3); setSwipe(from + (to - from) * e); if (k < 1) tween = requestAnimationFrame(step); else done(); };
        tween = requestAnimationFrame(step);
      };
      this.quickSettings.addEventListener("pointerdown", (e) => {
        if (sw && e.isPrimary) end({ pointerId: sw.id }, true);      // a first finger while an earlier swipe is still "held": its release never arrived; settle it, or the back swipe is dead from then on
        if (this.#pages.dataset.page === "main" || e.button > 0 || sw) return;
        const r = this.quickSettings.getBoundingClientRect();
        if (e.clientX - r.left > EDGE && e.clientX > EDGE) return;
        if (e.target.closest(".nav-back")) return;
        e.stopPropagation();                               // the narrow edge strip belongs to the back gesture (sliders and the like do not follow)
        sw = { id: e.pointerId, x0: e.clientX, y0: e.clientY, w: r.width, on: false, lastX: e.clientX, lastT: performance.now(), v: 0 };
      }, true);
      window.addEventListener("pointermove", (e) => {
        if (!sw || e.pointerId !== sw.id) return;
        const dx = e.clientX - sw.x0, dy = e.clientY - sw.y0;
        if (!sw.on) {
          if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { sw = null; return; }   // scrolling vertically
          if (dx < 8) return;
          sw.on = true; cancelAnimationFrame(tween);
          try { this.quickSettings.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }
          setSwipe(0); this.#pages.classList.add("swiping");
        }
        const now = performance.now();
        sw.v = 0.7 * sw.v + 0.3 * ((e.clientX - sw.lastX) / Math.max(1, now - sw.lastT)); sw.lastX = e.clientX; sw.lastT = now;
        setSwipe(dx / sw.w);
      });
      const end = (e, cancelled) => {
        if (!sw || e.pointerId !== sw.id) return;
        const s = sw; sw = null;
        if (!s.on) return;
        const p = parseFloat(this.#pages.style.getPropertyValue("--swipe")) || 0;
        const back = !cancelled && (p > 0.4 || (s.v > 0.45 && p > 0.05));
        finish(p, back ? 1 : 0, () => {
          if (back) this.goPage("main");
          this.#pages.classList.remove("swiping"); this.#pages.style.removeProperty("--swipe");
        });
        haptic(back ? "light" : "tick");
      };
      window.addEventListener("pointerup", (e) => end(e, false));
      window.addEventListener("pointercancel", (e) => end(e, true));
    }
    {
      let down = null, skipClick = false;                     // down = { id, y, base, q, past }
      this.menuBtn.addEventListener("pointerdown", (e) => {
        if (e.button > 0) return;
        if (down) { end({ pointerId: down.id }, true); skipClick = false; }          // the previous finger never reported its release (a second finger came down, or the system took the gesture): settle that drag first, or the panel stays out for good
        down = { id: e.pointerId, y: e.clientY, base: this.quickIsOpen() ? 1 : 0, q: null, past: this.quickIsOpen() };
        try { this.menuBtn.setPointerCapture(e.pointerId); } catch { /* synthetic events / old browsers: dragging out of the button loses moves, but tapping still works */ }
      });
      this.menuBtn.addEventListener("pointermove", (e) => {
        if (!down || e.pointerId !== down.id) return;
        const dy = down.y - e.clientY;                        // up is positive
        if (down.q == null) {
          if (Math.abs(dy) < 8) return;                       // not moved enough yet: treat as a tap
          this.renderSettings(); this.placeQuick(); this.quick.classList.add("dragging");
        }
        let q = down.base + dy / QUICK_PULL;
        q = q > 1 ? 1 + (1 - Math.exp(-(q - 1) * 1.2)) * 0.1 : Math.max(0, q);   // pulled too far: a little rubber-band feel
        down.q = q;
        this.quick.style.setProperty("--q", q.toFixed(3));
        const past = q >= QUICK_HALF;
        if (past !== down.past) { down.past = past; haptic("tick"); }           // crossed the threshold: buzz (both ways)
      });
      const end = (e, cancelled) => {
        if (!down || e.pointerId !== down.id) return;
        const d = down; down = null;
        if (d.q == null) return;                              // not dragged: leave it to click
        skipClick = true; setTimeout(() => { skipClick = false; }, 400);
        this.quick.classList.remove("dragging"); this.quick.style.removeProperty("--q");
        const open = cancelled ? d.base === 1 : d.q >= QUICK_HALF;
        if (open !== (d.base === 1)) haptic("soft");
        this.setQuick(open);
      };
      this.menuBtn.addEventListener("pointerup", (e) => end(e, false));
      this.menuBtn.addEventListener("pointercancel", (e) => end(e, true));
      this.menuBtn.addEventListener("lostpointercapture", (e) => end(e, true));          // (after a normal release this finds nothing left to end)
      document.addEventListener("visibilitychange", () => { if (down && document.hidden) end({ pointerId: down.id }, true); });      // left the app mid-drag: the release never arrives
      this.menuBtn.addEventListener("click", () => {
        if (skipClick) { skipClick = false; return; }
        haptic("soft");
        if (this.quickIsOpen()) this.closeQuick(); else this.openQuick();
      });
      // tapping outside the panel, the knobs and the player: close, and that one tap does not count (so it does not hit a song underneath).
      // The player (#bar, #scrubber; the settings button is in it) works as usual while the panel is open: pause, skip, seek, and the settings button closes the panel by its own click.
      // Only the click of the tap that closed the panel is dropped, and the next press forgets it: a time window alone also ate the next tap after a fast double tap on iOS, whose second tap may bring no click
      let swallowUntil = 0;
      document.addEventListener("pointerdown", (e) => {
        swallowUntil = 0;
        if (!this.quickIsOpen() || (e.target instanceof Element && e.target.closest("#quick, .bottom, #bar, #scrubber, #langMenu, #confirm, #knobMenu"))) return;
        e.stopPropagation(); this.closeQuick(); swallowUntil = performance.now() + 700;
      }, true);
      document.addEventListener("click", (e) => { if (performance.now() < swallowUntil) { swallowUntil = 0; e.stopPropagation(); e.preventDefault(); } }, true);
      window.addEventListener("resize", () => { if (this.quickIsOpen()) { this.placeQuick(); this.fitNavTitle(); } });
      // the toolbar slides to its new place (a 0.6 s transform) when the layout changes, e.g. while an iPad window is resized: placed again once it arrives, or the panel stayed where the toolbar started from
      this.#toolbar.addEventListener("transitionend", (e) => { if (e.target === this.#toolbar && e.propertyName === "transform" && this.quickIsOpen()) this.placeQuick(); });
      // language changed: the titles' text was replaced (only the page titles are watched, not the whole panel, whose numbers keep changing while sliders are dragged)
      const titles = new MutationObserver(() => this.fitNavTitle());
      for (const el of this.#pages.querySelectorAll(".nav-title")) titles.observe(el, { subtree: true, characterData: true, childList: true });
    }
    setHapticsEnabled(this.settings.haptics);
    $("eqBandsFull").classList.add("full");
    // the segmented control's thumb (.seg::before in styles/controls.css): measure where the selected segment is and how wide, write --sx / --sw; remeasure when the selection changes or the size changes (the page has just been shown)
    {
      const place = (seg) => { const on = seg.querySelector('[aria-checked="true"]'); if (!on || !on.offsetWidth) return; seg.style.setProperty("--sx", `${on.offsetLeft}px`); seg.style.setProperty("--sw", `${on.offsetWidth}px`); };
      for (const seg of document.querySelectorAll(".seg")) {
        new MutationObserver(() => place(seg)).observe(seg, { attributes: true, subtree: true, attributeFilter: ["aria-checked"] });
        new ResizeObserver(() => place(seg)).observe(seg);
        place(seg);
      }
    }
    // the switch at the top of a sub-page is the same setting as the one in that row of the first page
    for (const m of document.querySelectorAll("[data-mirror]")) m.onchange = () => { const main = $(m.dataset.mirror); main.checked = m.checked; main.onchange(); };
    this.stepCustom = !STEP_CHOICES.includes(this.settings.pitchStep);
    for (const b of $("pitchStepSeg").children) b.onclick = () => {
      haptic("selection");
      this.stepCustom = b.dataset.v === "custom";
      if (this.stepCustom) { this.renderPitchPage(); if (matchMedia("(hover: hover) and (pointer: fine)").matches) $("pitchStepInput").focus(); }
      else this.setPitchStep(+b.dataset.v);
    };
    $("pitchStepInput").onchange = () => this.setPitchStep(parseFloat($("pitchStepInput").value));
    $("pitchStepInput").onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter") $("pitchStepInput").blur(); };
    for (const b of $("pitchRangeSeg").children) b.onclick = () => {
      if (this.settings.pitchRange === +b.dataset.v) return;
      haptic("selection");
      this.settings.pitchRange = +b.dataset.v;
      this.settings.pitch = Math.min(this.settings.pitchRange, Math.max(-this.settings.pitchRange, this.settings.pitch));      // narrowing the limits: pull back values outside them
      this.tempo.setPitch(this.settings.pitch, false, false);
      this.shell.saveSettings(); this.playback.applyParams(); this.tempo.fitPitchKnob(); this.renderPitchPage();
    };
    // Waveform style: tapping either one makes it a choice that stays, even the one already shown while the setting is "auto" (decided by the screen size)
    for (const b of $("waveStyle").children) b.onclick = () => { if (this.settings.waveStyle === b.dataset.v) return; this.settings.waveStyle = b.dataset.v; haptic("selection"); this.shell.saveSettings(); this.renderSettings(); };
    // Appearance: auto (follow the system) / light / dark. Page colours are switched by theme-boot.js (<html data-theme>); in the app the native parts such as the status bar follow too
    for (const b of $("themeSeg").children) b.onclick = () => { if (this.settings.theme === b.dataset.v) return; this.settings.theme = b.dataset.v; haptic("selection"); this.shell.saveSettings(); this.renderSettings(); this.applyTheme(); };
    DARK.addEventListener("change", () => nativeAppearance(this.settings.theme, DARK.matches));     // the system switched while on "auto": Android's status bar icons follow
    for (const k of this.toggles) $(k).onchange = () => {
      this.settings[k] = $(k).checked;
      if (k === "haptics") setHapticsEnabled(true);          // buzz on the tap that turns it off too (the last one), and on the one that turns it on
      haptic("light");
      if (k === "haptics") setHapticsEnabled(this.settings.haptics);
      this.shell.saveSettings(); this.renderSettings();
      if (k === "formantOn") this.sheets.formantSwitched();      // songs on "advanced": toggling the switch changes the source (see sheets.js)
      if (k === "metro") { this.metro.setOn(this.settings.metro); this.playback.applyQuiet(); }
      if (k === "compOn") this.player.setComp(compConfig(this.settings));
      if (k === "tagBpm") { for (const t of this.lib.tracks) this.beats.fixBpm(t); this.trackList.rerenderBpmCells(); if (this.loader.current) this.nowBar.showNow(this.loader.current, false); if (this.settings.sortBy === "bpm") this.trackList.scheduleRelist(); }
      if (k === "debug") this.setDebug(this.settings.debug);
      if (k === "eqOn") this.sound.pushEq();
      // very slow speeds on / off: the left half of the knob's scale changes (lowest ×0.05 / ×0.15); when turning off while slower than ×0.15, pull back to ×0.15
      if (k === "extraSlow") { this.settings.speed = Math.max(speedFloor(this.settings), this.settings.speed); this.tempo.setSpeed(this.settings.speed, false, false); this.shell.saveSettings(); }
      if (k === "normalize") this.playback.applyGain();
      if (k === "fold") this.trackList.rerenderBpmCells();
      this.playback.applyParams();
      this.beatPanel.renderMetro();
    };
    // Half-beat fix: for syncopated songs (moombahton and the like) the grid may be half a beat off; when on, analysis checks and corrects it. On by default in the player
    // (halfBeat in DEFAULT_SETTINGS); detectBeatgrid itself leaves it off unless asked, because its thresholds were set on one library without labelled data.
    // Toggling it invalidates every existing result and everything must be re-measured, so it asks first.
    // double-tempo fix: for songs measured too slow, a small learned model decides whether to double (on by default, see analysis/tempo-octave.js).
    for (const [id, key, opt, name] of [["halfBeat", "halfBeat", "halfBeat", "Off-Beat Correction"], ["octaveFix", "octaveFix", "octave", "Double-Time Correction"]]) $(id).onchange = async () => {
      const want = $(id).checked;
      haptic("light");
      const ok = await this.popups.askConfirm(`${want ? "Enabling" : "Disabling"} ${name} requires rebuilding the analysis cache. All songs will be re-analyzed. Continue?`);
      if (!ok) { $(id).checked = this.settings[key]; return; }
      this.settings[key] = want; this.shell.saveSettings();
      this.lib.setOptions({ [opt]: want });
      this.remeasure("Re-analyzing…");
    };
    // clear the analysis cache: re-measure from scratch right after (otherwise the list still shows the old numbers, or stays at "queued")
    $("clearCache").onclick = async () => {
      haptic("light");
      if (!(await this.popups.askConfirm("Clearing the analysis cache means every song will be analyzed again, which can take a while for a large library. BPM and beat adjustments you made yourself are kept. Clear the cache?", "Clear"))) return;
      await cacheClear(); this.remeasure("Cache cleared. Re-analyzing…"); haptic("success"); this.closeQuick();
    };
    // the last line of settings: the version and when this package was built (written into the page by app/scripts/build-web.mjs)
    { const m = document.querySelector('meta[name="app-build"]'); if (m && m.content) { const v = document.querySelector('meta[name="app-version"]'); $("buildInfo").textContent = `${v && v.content ? `Version ${v.content} · ` : ""}Build ${m.content}`; $("buildInfo").hidden = false; } }
  }
  /** measure every song again (the analysis options changed, the cache was cleared): the song playing and the next few go first */
  remeasure(status) {
    this.lib.reanalyze();
    this.lib.prioritize(this.loader.current ? [this.loader.current, ...this.queue.upcoming(PRIORITY_AHEAD)] : []);
    this.nowBar.setStatus(status);
  }
  quickIsOpen() { return this.quick.classList.contains("open"); }
  /** the settings card does not fit and content is hidden below: fade the bottom edge to show it scrolls */
  markQuickMore() { return this.quickSettings.classList.toggle("more", this.quickScroll.scrollTop + this.quickScroll.clientHeight < this.quickScroll.scrollHeight - 8); }
  /** position and width follow the toolbar: 8px above it, aligned left and right, growing out of the "Settings" button. --top = the toolbar's top edge, which CSS uses to compute the panel's maximum height */
  placeQuick() {
    // Sits above the knob row. With the knobs on the side (foldables): in two columns it covers the right column with the list and slides in from the right (not covering the waveform on the left);
    // in one column it sits above the player and also slides in from the right (the slide is in .side-dock .quick in panel.css)
    const side = document.documentElement.classList.contains("side-dock"), deck = $("deck").getBoundingClientRect(), list = $("list").getBoundingClientRect();
    const b = this.menuBtn.getBoundingClientRect();
    let r = side ? deck : this.#toolbar.getBoundingClientRect();
    const over = side && list.left >= deck.right - 1;
    if (over) r = { left: list.left, width: list.width, top: list.bottom + 8 };      // +8: subtracted uniformly below (the panel's bottom edge lines up exactly with the list's)
    // when covering the list column: from the top of the search bar down to the bottom of the list (the whole column becomes settings), not just the lower part with half the list showing above
    this.quick.classList.toggle("over-list", over);
    // one column on a wide screen (iPad portrait, a large split-view window): the panel is only as wide as the toolbar, and the full-width list showed on both sides of it
    // and through the gap between its two cards. Then the list hides while the panel is open, the same way as when it covers the list column
    this.quick.classList.toggle("over-wide", !over && list.width > 0 && list.left < r.left - 40 && list.right > r.left + r.width + 40);
    this.quick.style.top = over ? `${$("listTools").getBoundingClientRect().top}px` : "";
    this.quick.style.left = `${r.left}px`; this.quick.style.width = `${r.width}px`; this.quick.style.bottom = `${window.innerHeight - r.top + 8}px`;
    this.quick.style.setProperty("--top", `${r.top}px`);
    this.markQuickMore();
    this.markQuickOverTop();
    this.quick.style.setProperty("--ox", `${(((b.left + b.width / 2 - r.left) / Math.max(1, r.width)) * 100).toFixed(1)}%`);
  }
  setQuick(open) {
    if (open !== this.quick.classList.contains("open")) open ? focusInto(this.quickSettings) : focusBack(this.quickSettings);      // the focus moves into the panel and back out with it (see dom.js)
    if (!open) this.endResize();                                 // closed before the paging height transition finished: let it close as usual
    this.quick.classList.toggle("open", open);
    this.quick.inert = !open;
    this.quick.setAttribute("aria-hidden", String(!open));
    this.menuBtn.setAttribute("aria-expanded", String(open)); $("sideMenu").setAttribute("aria-expanded", String(open));
    this.markQuickOverTop();
  }
  /**
   * When settings do not fit and the panel grows up under the status bar, it overlaps the top bar (the glass with the song playing). The top bar is a little wider than the panel with smaller corners,
   * so with the two pieces of glass stacked, a rim of the top bar shows outside the panel's four corners, like a double frame. So when the panel covers the top bar, the top bar hides first (see panel.css).
   * only the layout counts (the panel's bottom edge and height, regardless of where the opening animation is), and only while the panel is open.
   * Also hides the list behind a panel that covers its column, is narrower than it (placeQuick) or has grown over all of it; rechecked on every placement and size change, so turning the device keeps it right
   */
  markQuickOverTop() {
    const open = this.quickIsOpen(), bar = open ? $("nowBar").getBoundingClientRect() : null, badge = open ? $("bpmBadge").getBoundingClientRect() : null;
    const top = open ? window.innerHeight - (parseFloat(this.quick.style.bottom) || 0) - this.quick.offsetHeight : 0;
    // the list also hides when the panel has grown over all of it (tall settings, a short window): only slivers of it would show, through the gap between the two cards and beside their corners
    const list = open ? $("list").getBoundingClientRect() : null, q = open ? this.quick.getBoundingClientRect() : null;
    const coversList = open && list.height > 0 && top <= list.top + 24 && list.left < q.right && list.right > q.left;      // (not the list in the other column)
    document.body.classList.toggle("quick-over-list", open && (coversList || this.quick.classList.contains("over-list") || this.quick.classList.contains("over-wide")));      // hide the list first (see panel.css)
    document.body.classList.toggle("quick-over-top", open && bar.height > 0 && top < bar.bottom);
    // the big BPM number half under a tall panel (a wide one-column screen: the number sits further left than the panel) would peek out beside it: hidden the same way
    document.body.classList.toggle("quick-over-bpm", open && this.quick.classList.contains("over-wide") && badge.height > 0 && top < badge.bottom);
  }
  openQuick() { this.renderSettings(); this.goPage("main", false); this.quickScroll.scrollTop = 0; this.placeQuick(); this.setQuick(true); }
  /** the paging height transition (iOS / Safari): ended, or the panel closed / paged again midway; remove the fixed height and .resizing */
  endResize() { clearTimeout(this.resizeTimer); this.quickSettings.style.height = ""; this.quickSettings.classList.remove("resizing"); }
  /** When a sub-page's title does not fit (narrow screen, larger text, longer words in other languages): the top-left "‹ Settings" shrinks to just the arrow, giving the title room, like the system navigation bar.
   *  It measures how wide the title really needs to be rather than guessing from the screen width; remeasured on page change, window change and language change */
  fitNavTitle() {
    const page = [...this.#pages.children].find((p) => p.dataset.name === this.#pages.dataset.page), bar = page && page.querySelector(".nav-bar"), title = bar && bar.querySelector(".nav-title");
    if (!title) return;
    bar.classList.remove("tight");
    if (title.scrollWidth > title.clientWidth + 0.5) bar.classList.add("tight");
  }
  /** Switch a page in settings: main = the first page with every row, the others by the name in their data-name (eq, metro, models, log…). The settings card slides over, nothing else moves. */
  goPage(name, feel = true) {
    if (this.#pages.dataset.page === name) return;
    // The card's height follows the page's content (the metronome and EQ pages are much shorter than the first, so there is no big empty space).
    // The height change is animated (otherwise the card would snap shorter while the new page is still sliding in): measure the height before and after, then transition between them.
    // On iOS / Safari it is written in pixels for a CSS transition; elsewhere the card's transition is already taken by the "pop up" animation, so the height is animated separately with Web Animations
    const before = this.quickSettings.offsetHeight;
    this.endResize();
    if (this.resizeAnim) { this.resizeAnim.cancel(); this.resizeAnim = null; }
    this.#pages.dataset.page = name;
    for (const p of this.#pages.children) p.inert = p.classList.contains("main") ? name !== "main" : p.dataset.name !== name;
    this.fitNavTitle();
    if (feel && this.quickIsOpen()) {
      const after = this.quickSettings.offsetHeight;
      // during the animation the glass engine should not re-lay out its highlight every frame (that stutters): lay it out for the taller of the two ends, and again when the animation finishes
      if (after !== before) freezeGlass(this.quickSettings, 520, { w: this.quickSettings.offsetWidth, h: Math.max(before, after) });
      if (after !== before && IS_WEBKIT) {
        this.quickSettings.classList.add("resizing");            // for this short while the transition is on height (see styles/panel.css)
        this.quickSettings.style.height = `${before}px`;
        void this.quickSettings.offsetHeight;
        // start changing the height only after the new page has laid out and drawn a frame (doing both in the same frame stutters)
        requestAnimationFrame(() => { if (this.#pages.dataset.page === name) this.quickSettings.style.height = `${after}px`; });
        this.resizeTimer = setTimeout(this.endResize, 480);
      } else if (after !== before && typeof this.quickSettings.animate === "function" && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
        const anim = this.resizeAnim = this.quickSettings.animate([{ height: `${before}px` }, { height: `${after}px` }], { duration: 400, easing: "cubic-bezier(.4, 0, .2, 1)" });
        anim.onfinish = anim.oncancel = () => { if (this.resizeAnim === anim) this.resizeAnim = null; };
      }
    }
    if (feel) haptic("tick");
    if (name === "metro") this.beatPanel.renderMetro();
    if (name === "models") this.sheets.openModelsPage();
    requestAnimationFrame(this.markQuickMore);
  }
  closeQuick() { this.popups.closeLangMenu(); this.setQuick(false); }
  /** the switches follow the settings (the rows on the first page and their copies at the top of the sub-pages) */
  renderToggles() {
    for (const k of this.toggles) $(k).checked = this.settings[k];
    for (const m of document.querySelectorAll("[data-mirror]")) m.checked = !!this.settings[m.dataset.mirror];
  }
  renderSettings() {
    this.renderToggles();
    this.sound.renderSliders();
    this.beatPanel.renderVolume();
    for (const b of $("waveStyle").children) b.setAttribute("aria-checked", String(b.dataset.v === waveStyleOf(this.settings, screen.width, screen.height)));
    for (const b of $("themeSeg").children) b.setAttribute("aria-checked", String(b.dataset.v === this.settings.theme));
    for (const b of $("langMenu").querySelectorAll("[data-v]")) b.setAttribute("aria-checked", String(b.dataset.v === this.settings.lang));
    $("halfBeat").checked = this.settings.halfBeat; $("octaveFix").checked = this.settings.octaveFix;
    $("langName").textContent = { auto: "Auto", zh: "中文", en: "English" }[this.settings.lang] || "Auto";
    this.renderPitchPage(); this.sound.renderComp();
    this.beatPanel.renderMetro(); this.sound.renderEq();
    this.trackList.updateLibInfo();
  }
  renderPitchPage() {
    const which = this.stepCustom ? "custom" : String(this.settings.pitchStep);
    for (const b of $("pitchStepSeg").children) b.setAttribute("aria-checked", String(b.dataset.v === which));
    $("pitchStepRow").hidden = !this.stepCustom;
    if (document.activeElement !== $("pitchStepInput")) $("pitchStepInput").value = trimNum(this.settings.pitchStep);
    for (const b of $("pitchRangeSeg").children) b.setAttribute("aria-checked", String(+b.dataset.v === this.settings.pitchRange));
    $("pitchName").textContent = `${trimNum(this.settings.pitchStep)} · ±${this.settings.pitchRange}`;
  }
  setPitchStep(v) {
    if (!(v > 0)) return;
    this.settings.pitchStep = Math.min(12, Math.max(0.01, Math.round(v * 100) / 100));
    this.tempo.setPitchStep(this.settings.pitchStep);
    this.tempo.setPitch(this.settings.pitch);                         // move the current pitch onto the new steps
    this.shell.saveSettings(); this.renderPitchPage();
  }
  // debug info (the switch in settings, or ?debug=1 in the URL): small text at the top of the screen, audio buffer, underrun count…
  // The module is fetched on first use; whatever was asked for last decides once it has arrived (off again meanwhile: nothing starts; on twice: one text)
  async setDebug(on) {
    this.debugWanted = !!on;
    const m = on && !this.debugCtl ? await import("./debug.js") : null;
    if (this.debugWanted && !this.debugCtl && m) {
      const loader = this.loader;
      this.debugCtl = m.startDebug({ player: this.player, lib: this.lib, get current() { return loader.current; }, loadAt: () => loader.loadAt, profile: (log) => loader.profile(log) }, { glassRefracts });
    } else if (!this.debugWanted && this.debugCtl) { this.debugCtl.stop(); this.debugCtl = null; }
  }
  applyTheme() { setThemeMode(this.settings.theme); nativeAppearance(this.settings.theme, DARK.matches); }
}

SettingsPanel.uses = ["beatPanel","beats","loader","nowBar","playback","popups","queue","sheets","shell","sound","tempo","trackList"];
SettingsPanel.shares = ["lib","metro","player","settings"];
