// row-menu.js — the long-press menu of a song: fine-tune the BPM (a draft at first, applied when the menu closes), adjust beats, export.
// Other classes are reached as this.xxx (see part.js); start-up work goes in boot…, called in order by app.js.
import { freezeGlass } from "../widgets/glass.js";
import { haptic } from "../platform/haptics.js";
import { trimNum } from "./number-menu.js";
import { $, focusInto, focusBack, holdRepeat } from "./dom.js";
import { Part } from "./part.js";
import { SONG_BPM_MIN, SONG_BPM_MAX } from "../core.js";

export class RowMenu extends Part {
  #menuTrack = null;               // the song whose long-press menu is open (BPM and beat adjustments apply to it)
  menuRow = null;
  draft = null;                                         // { bpm (0 = none yet), reset (back to the detected value / the value in the file) }
  taps = [];

  // readable but not writable by other pieces (changes only through this class's methods)
  get menuTrack() { return this.#menuTrack; }
  boot() {
    this.rowMenu = $("rowMenu");
    for (const b of document.querySelectorAll("[data-rm-back]")) b.onclick = () => { haptic("selection"); if (this.#menuTrack) this.renderRowMenuMain(this.#menuTrack); this.showRowMenuPage("main", -1); };
    {
      const bump = (d) => { if (!this.#menuTrack || !this.draft) return; this.setDraft(Math.round(((this.draft.bpm > 0 ? this.draft.bpm : 120) + d) * 100) / 100); haptic("tick"); this.renderTune(); };
      $("rmBpm").onclick = () => { if (!this.#menuTrack) return; this.taps = []; this.startDraft(this.#menuTrack); haptic("light"); this.showRowMenuPage("tune", 1); this.renderTune(); };
      $("rmBeatBtn").onclick = () => { if (!this.#menuTrack) return; haptic("light"); this.showRowMenuPage("beat", 1); };
      // type a number directly
      $("rmValue").onchange = () => { const v = parseFloat($("rmValue").value); if (this.#menuTrack && v >= SONG_BPM_MIN && v <= SONG_BPM_MAX) { this.setDraft(v); haptic("light"); } this.renderTune(); };
      $("rmValue").onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter") $("rmValue").blur(); };
      $("rmTap").addEventListener("pointerdown", (e) => { e.preventDefault(); this.tapTempo(); });
      $("rmTap").onkeydown = (e) => { if (e.key === "Enter" || e.code === "Space") { e.preventDefault(); this.tapTempo(); } };
      // metronome: play this song and listen whether the beats are right (play it first if it is not the one playing)
      const menuMetro = async () => {
        const t = this.#menuTrack;
        if (!t) return;
        haptic("light");
        const on = !(this.settings.metro && this.loader.current === t && (this.player.playing || this.playback.wantPlaying));
        this.settings.metro = on; this.shell.saveSettings(); this.metro.setOn(on); this.playback.applyQuiet();      // (the switch in settings follows in renderSettings below)
        if (on && this.loader.current !== t) await this.loader.playTrack(t);
        else if (on && !this.player.playing && !this.playback.wantPlaying) this.playback.togglePlay();
        this.panel.renderSettings(); if (this.#menuTrack === t) { this.previewDraft(); this.renderTune(); this.beatPanel.renderBeat(); }      // after a song change / settings refresh, the metronome keeps clicking by the draft
      };
      $("rmMetro").onclick = menuMetro;
      $("rmBeatMetro").onclick = menuMetro;
      $("rmExport").onclick = () => { haptic("light"); const t = this.#menuTrack; this.closeRowMenu(); if (t) this.sheets.openExport(t); };
      $("rmHalf").onclick = () => { if (this.#menuTrack && this.draft && this.draft.bpm > 0) { this.setDraft(this.draft.bpm / 2); haptic("light"); this.renderTune(); } };
      $("rmDouble").onclick = () => { if (this.#menuTrack && this.draft && this.draft.bpm > 0) { this.setDraft(this.draft.bpm * 2); haptic("light"); this.renderTune(); } };
      $("rmRound").onclick = () => { if (this.#menuTrack && this.draft && this.draft.bpm > 0) { this.setDraft(Math.round(this.draft.bpm)); haptic("light"); this.renderTune(); } };
      // reset: the draft goes back to the value in the file ("Prefer BPM from song tags" on and one present) or the detected value
      $("rmReset").onclick = () => {
        const t = this.#menuTrack;
        if (!t || !this.draft) return;
        const back = this.settings.tagBpm && t.tagBpm > 0 ? t.tagBpm : t._auto > 0 ? t._auto : 0;
        this.draft = { bpm: back, reset: true };
        this.previewDraft(); haptic("light"); this.renderTune();
      };
      // − / +: one step per click, hold for continuous adjustment
      for (const [id, d] of [["rmDown", -0.1], ["rmUp", 0.1], ["rmDown1", -1], ["rmUp1", 1]]) holdRepeat($(id), () => bump(d), 420, 70);
      let swallow = 0;
      document.addEventListener("pointerdown", (e) => {
        if (!this.rowMenuOpen() || (e.target instanceof Element && e.target.closest("#rowMenu"))) return;
        e.stopPropagation(); this.closeRowMenu(); swallow = performance.now() + 700;       // tapping outside the menu: close it, and the tap does not count
      }, true);
      document.addEventListener("click", (e) => { if (performance.now() < swallow) { swallow = 0; e.stopPropagation(); e.preventDefault(); } }, true);
    }
  }
  rowMenuOpen() { return this.rowMenu.classList.contains("open"); }
  /** the menu's first page: BPM, beats (beats per bar, off-beat or not); for songs shifted by detection (half-beat fix) and not changed by the user, a line under the title */
  renderRowMenuMain(t) {
    if (!t || this.#menuTrack !== t) return;
    $("rmSub").hidden = !(this.beats.beatOf(t).half == null && this.beats.ana(t).halfShift);
    $("rmBpmNow").textContent = t.bpm > 0 ? trimNum(t.bpm) : "Not detected";
    const g = t.bpm > 0 ? this.beats.gridOf(t) : null;
    $("rmBeatNow").textContent = g ? `${g.beatsPerBar}/4${this.beats.halfOn(t) ? " · Off-beat" : ""}` : "";
    this.sheets.renderStemRow();
  }
  /** the menu changed pages (height changed): still attached to the row, but within the screen */
  placeRowMenu() {
    const r = this.menuRow, w = Math.min(320, window.innerWidth - 32);
    if (!r) return;
    this.rowMenu.style.width = `${w}px`;
    this.rowMenu.style.left = `${Math.max(16, Math.min(window.innerWidth - w - 16, r.left + r.width / 2 - w / 2))}px`; this.rowMenu.style.right = "auto";
    const h = this.rowMenu.offsetHeight, below = window.innerHeight - r.bottom - 6, above = r.top - 6;
    if (h + 16 <= below || below >= above) { this.rowMenu.style.top = `${Math.max(16, Math.min(r.bottom + 6, window.innerHeight - h - 16))}px`; this.rowMenu.style.bottom = "auto"; this.rowMenu.style.transformOrigin = "50% 0"; }
    else { this.rowMenu.style.top = "auto"; this.rowMenu.style.bottom = `${Math.max(16, Math.min(window.innerHeight - r.top + 6, window.innerHeight - h - 16))}px`; this.rowMenu.style.transformOrigin = "50% 100%"; }
  }
  /**
   * Menu pages: main = the buttons, tune = fine-tune BPM, beat = adjust beats. dir = 1 inwards (the new page slides in from the right), -1 back (from the left),
   * 0 no animation (menu just opened). The menu's height transitions from the old page to the new one rather than snapping
   */
  showRowMenuPage(name, dir = 0) {
    const pages = { main: $("rmActions"), tune: $("rmTune"), beat: $("rmBeat") }, before = this.rowMenu.offsetHeight;
    for (const [k, el] of Object.entries(pages)) { el.hidden = k !== name; el.classList.remove("in", "back"); }
    this.beatPanel.stopBeatInfo();
    if (name === "beat") this.beatPanel.startBeatInfo();
    this.placeRowMenu();
    if (!dir || !this.rowMenu.classList.contains("open") || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    void pages[name].offsetWidth;
    pages[name].classList.add(dir > 0 ? "in" : "back");
    const after = this.rowMenu.offsetHeight;
    if (after !== before && typeof this.rowMenu.animate === "function") {
      freezeGlass(this.rowMenu, 380, { w: this.rowMenu.offsetWidth, h: Math.max(before, after) });
      // when the menu is placed along the bottom edge (transformOrigin at the bottom) it grows upwards: no separate positioning needed
      this.rowMenu.animate([{ height: `${before}px` }, { height: `${after}px` }], { duration: 300, easing: "cubic-bezier(.4, 0, .2, 1)" });
    }
  }
  openRowMenu(t, rowEl) {
    if (this.panel.quickIsOpen()) this.panel.closeQuick();
    this.trackList.closeSortMenu();
    this.#menuTrack = t;
    $("rmTitle").textContent = t.title;
    this.renderRowMenuMain(t);
    this.taps = []; this.draft = null;
    // attached to this row: below if there is room, above otherwise; centred horizontally (placed again after paging changes the height, see placeRowMenu)
    this.menuRow = rowEl.getBoundingClientRect();
    this.showRowMenuPage("main");
    this.rowMenu.classList.add("open"); this.rowMenu.inert = false; this.rowMenu.setAttribute("aria-hidden", "false");
    focusInto(this.rowMenu);
  }
  closeRowMenu() {
    this.commitDraft();                                          // the BPM changed in the menu is only applied to the song now
    if (this.rowMenu.classList.contains("open")) focusBack(this.rowMenu);
    this.rowMenu.classList.remove("open"); this.rowMenu.inert = true; this.rowMenu.setAttribute("aria-hidden", "true"); this.#menuTrack = null;
    this.beatPanel.stopBeatInfo();
  }
  // Adjusting the BPM in the menu is a "draft" at first: the metronome clicks by the new number right away (so you can hear if it is right), but the song itself does not change;
  // with sync on, every BPM change would change the playback speed, and you cannot match beats while the tempo shifts with every tap. Only closing the menu applies the draft to the song (sync multiplier, the number in the list).
  startDraft(t) { this.draft = { bpm: t.bpm > 0 ? t.bpm : 0, reset: false }; }
  setDraft(bpm) {
    if (!this.draft || !(bpm > 0)) return;
    this.draft.bpm = Math.round(Math.min(SONG_BPM_MAX, Math.max(SONG_BPM_MIN, bpm)) * 100) / 100; this.draft.reset = false;
    this.previewDraft();
  }
  /** the metronome clicks by the draft (only when this song is the one playing) */
  previewDraft() {
    const t = this.#menuTrack;
    if (!t || t !== this.loader.current || !this.draft || !(this.draft.bpm > 0)) return;
    const g = this.beats.gridOf(t) || { anchor: this.beats.ana(t).anchor || 0, beatsPerBar: this.beats.beatOf(t).per || this.beats.ana(t).beatsPerBar || 4, barOffset: null };
    this.metro.setGrid({ ...g, bpm: this.draft.bpm }, this.beats.offsetOf(t) / 1000);
  }
  commitDraft() {
    const t = this.#menuTrack, d = this.draft;
    this.draft = null;
    if (!t || !d) return;
    if (d.reset) { if (this.prefs.hasBpm(t)) this.beats.setBpmFix(t, 0); }
    else if (d.bpm > 0 && Math.abs(d.bpm - (t.bpm || 0)) > 0.004) this.beats.setBpmFix(t, d.bpm);
    if (t === this.loader.current) { this.playback.applyParams(); this.beatPanel.renderMetro(); }    // put the metronome back on the real beats even if the draft did not change
  }
  renderTune() {
    const t = this.#menuTrack;
    if (!t) return;
    if (!this.draft) this.startDraft(t);
    const shown = this.draft.bpm;                                // the menu shows the draft
    if (document.activeElement !== $("rmValue")) $("rmValue").value = shown > 0 ? trimNum(shown) : "";
    const auto = t._auto > 0 ? trimNum(t._auto) : null, tag = t.tagBpm > 0 ? trimNum(t.tagBpm) : null;
    // where the draft came from: reset = the value in the file / the detected value; unchanged = the original source; changed = the user's own
    const base = this.settings.tagBpm && t.tagBpm > 0 ? "tag" : "auto";
    const src = this.draft.reset ? base : Math.abs(shown - (t.bpm || 0)) < 0.005 ? t.bpmFrom : "manual";
    const fixed = src === "manual";
    const from = src === "manual" ? "manual value" : src === "tag" ? "file tag value" : auto ? "detected value" : "";
    $("rmNote").textContent = [from ? `In use: ${from}` : "No beat detected. Enter a BPM or use Tap Tempo.", src !== "auto" && auto ? `detected value ${auto}` : "", src !== "tag" && tag ? `file tag value ${tag}` : ""].filter(Boolean).join(" · ");
    $("rmReset").disabled = !fixed;
    $("rmReset").textContent = tag && this.settings.tagBpm ? "Reset to File Tag" : "Reset to Detected";
    $("rmMetro").setAttribute("aria-pressed", String(this.settings.metro && this.loader.current === t && (this.player.playing || this.playback.wantPlaying)));
    $("rmTap").textContent = this.taps.length >= 2 ? `Tap Tempo · ${this.taps.length} taps` : "Tap Tempo";
  }
  // tap along with the beat: 4 taps or more give a BPM from the intervals between taps (median, so one shaky tap does not count); a 2 s pause starts over
  tapTempo() {
    const now = performance.now();
    if (this.taps.length && now - this.taps[this.taps.length - 1] > 2000) this.taps = [];
    this.taps.push(now);
    if (this.taps.length > 16) this.taps.shift();
    haptic("tick");
    if (this.taps.length >= 4) {
      const gaps = this.taps.slice(1).map((x, i) => x - this.taps[i]).sort((a, b) => a - b), mid = gaps[gaps.length >> 1];
      const good = gaps.filter((g) => Math.abs(g - mid) < mid * 0.25), mean = good.reduce((a, b) => a + b, 0) / good.length;
      const bpm = 60000 / mean;
      if (this.#menuTrack && bpm >= SONG_BPM_MIN && bpm <= SONG_BPM_MAX) this.setDraft(Math.round(bpm * 10) / 10);
    }
    this.renderTune();
  }
}

RowMenu.uses = ["beatPanel","beats","loader","panel","playback","sheets","shell","trackList"];
RowMenu.shares = ["metro","player","prefs","settings"];
