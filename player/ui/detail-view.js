// detail-view.js — the detail view: fine waveform, A-B loop (set points, fine-tune, save, halve / double).
// Other classes are reached as this.xxx (see part.js); start-up work goes in boot…, called in order by app.js.
import { DetailWave } from "../widgets/detail.js";
import { freezeGlass } from "../widgets/glass.js";
import { haptic } from "../platform/haptics.js";
import { $ } from "./dom.js";
import { engineParams, nearestBeat, beatAfter, beatsSpan, sanitizeLoops, fmtTimeFine, beatsBetween } from "../core.js";
import { Part } from "./part.js";

// A / B: tap = set at the current position; hold still (0.4 s) and drag sideways = adjust that point.
// The hold stops the song first (otherwise looping while adjusting, what you hear would not match what you see), and the waveform parks on that point and follows the finger, moving as far as the finger moves
// (zoom the waveform in first for finer adjustment). With "snap to beats" on, it jumps beat by beat. On release, playback continues from the in point (or 2 s before the out point when adjusting the out point); if it was not playing it stays there.
// Haptics: a medium one when the hold takes effect, "selection" for each step passed (one beat / 0.05 s), a rigid one at a limit (the in point cannot pass the out point or leave the song), a light one on release
const ADJ_HOLD = 400;
const ADJ_MIN = 0.03;
const DETAIL_OUT = 190;      // closing: the detail view takes this long to shrink back (as long as dt-out in styles/detail.css), and the list returns only after it finishes

export class DetailView extends Part {
  // How the loop works (the button logic):
  //   A = set the current position as the in point; B = set the out point, after which looping starts at once (jumping back to A). For songs with beats and "snap to beats" on: lands on the nearest beat.
  //   Loop = on / off. With neither A nor B set and a song with beats: loop one bar from the current beat and start right away.
  //   ÷2 / ×2 = keep the in point, halve / double the length. Clear = remove both A and B.
  //   Save = record the current A–B among this song's loop points; tapping an item in the list = use it (jump to its in point and loop), tapping it again = turn it off.
  //   Seeking past the out point: the loop turns itself off (otherwise that part could never be reached). Song change: the loop turns off and A, B are cleared; saved loop points remain.
  #loopA = null;
  #loopB = null;
  #loopOn = false;
  loopSnap = true;
  detailReady = false;      // set once the detail view is built; calls from elsewhere before that return at once
  detailCloseT = 0;

  // readable but not writable by other pieces (changes only through this class's methods)
  get loopOn() { return this.#loopOn; }
  get loopA() { return this.#loopA; }
  get loopB() { return this.#loopB; }
  boot() {
    try { this.loopSnap = localStorage.getItem("prostretch-loop-snap") !== "0"; } catch { /* unreadable: use the default */ }
    this.detail = new DetailWave({
      position: this.heardPos,
      onseek: (sec) => this.playback.seekTo(sec),
      ontime: (sec, dragging) => { const el = $("dtTime"), text = fmtTimeFine(sec); if (el.textContent !== text) el.textContent = text; el.classList.toggle("scrub", dragging); },
    });
    this.detail.mount($("dtWave"));
    this.detail.setBeats((from, to) => (this.loader.current && this.metro.grid ? beatsBetween(this.metro.grid, from, to, this.metro.offset) : null));
    $("dtLoop").onclick = this.toggleLoop;
    $("dtSave").onclick = this.saveLoop;
    this.adjA = this.makeAdjust("a", $("dtA"), this.setLoopA);
    this.adjB = this.makeAdjust("b", $("dtB"), this.setLoopB);
    this.bindAdjust($("dtA"), this.adjA, this.setLoopA);
    this.bindAdjust($("dtB"), this.adjB, this.setLoopB);
    this.detail.onflag = {                                         // the A / B markers on the waveform: hold and drag, the marker follows the finger
      begin: (w) => (w === "a" ? this.adjA : this.adjB).begin(),
      move: (w, sec) => { (w === "a" ? this.adjA : this.adjB).to(sec); },
      end: (w) => (w === "a" ? this.adjA : this.adjB).end(),
    };
    $("dtHalf").onclick = () => this.scaleLoop(0.5);
    $("dtDouble").onclick = () => this.scaleLoop(2);
    $("dtClear").onclick = () => this.clearLoop();
    this.detailReady = true;
    this.renderLoop();
    $("dtSnap").onclick = () => { haptic("light"); this.loopSnap = !this.loopSnap; try { localStorage.setItem("prostretch-loop-snap", this.loopSnap ? "1" : "0"); } catch {} this.renderLoop(); };
    // tapping "now playing" at the top: open / close the detail view (closing leaves the list at the song playing)
    $("nowBar").onclick = () => { if (!this.loader.current) return; haptic("light"); this.setDetail(!this.detailOpen()); };
    $("nowBar").addEventListener("keydown", (e) => { if (e.key === "Enter" || e.code === "Space") { e.preventDefault(); e.stopPropagation(); $("nowBar").onclick(); } });
  }
  /**
   * Where playback really is (seconds), not folded back by the loop. "Should it jump back to the in point" can only be decided on this:
   * heardPos folds positions after the out point into A–B (for display); right after switching to another loop, with the position actually far past the new out point, the folded value looks "already inside the loop",
   * so it would not jump, the playback thread would not either (it only handles positions within 2 s past the out point), and the song would play on as if the loop were off (it happens when tapping back and forth in the loop list)
   */
  rawPos() {
    let p = this.player.playing ? this.metro.position() : null;
    if (p == null) p = this.player.position || 0;
    return Math.max(0, p);
  }
  /** the position being heard now (seconds): extrapolated by the sound-card clock while playing (finer than the playback thread's twenty-odd progress reports a second), wrapping along when the loop wraps */
  heardPos() {
    let p = this.rawPos();
    if (this.#loopOn && this.#loopA != null && this.#loopB != null && p >= this.#loopB) p = this.#loopA + ((p - this.#loopB) % (this.#loopB - this.#loopA));
    return Math.max(0, p);
  }
  loopGrid() { return this.loopSnap && this.loader.current && this.metro.grid && this.metro.grid.bpm > 0 ? this.metro.grid : null; }
  loopValid() { return this.#loopA != null && this.#loopB != null && this.#loopB - this.#loopA >= 0.02; }
  /** the loop's state changed: tell the playback thread and metronome; both waveforms and the buttons follow */
  applyLoop() {
    const on = this.#loopOn && this.loopValid();
    this.#loopOn = on;
    if (on) { this.player.setLoop(this.#loopA, this.#loopB); this.metro.setLoop(this.#loopA, this.#loopB); } else { if (this.player.loop) this.player.setLoop(); this.metro.setLoop(); }
    this.renderLoop();
  }
  loopLength(a, b) {
    const g = this.loader.current && this.metro.grid && this.metro.grid.bpm > 0 ? this.metro.grid : null, n = g ? beatsSpan(g, a, b, this.metro.offset) : null;
    if (n != null && n > 0.2 && Math.abs(n * 8 - Math.round(n * 8)) < 0.06) {      /* 0.06 / 8 beats ≈ 3 ms: A and B are each rounded to the ms, and a difference this small still counts as whole beats */ const v = Math.round(n * 8) / 8; const part = { 0.5: "½", 0.25: "¼", 0.125: "⅛" }[v]; return { main: `${part || v} ${part || v === 1 ? "beat" : "beats"}`, sub: "" }; }      // ½, ¼, ⅛ as fractions (one character: "1/4 beats" would read as a time signature); other eighths as they are (0.75, 1.5, 2.125)
    // written in seconds: with the tempo changed (knob or BPM sync) write the actual playing time, with the original length in brackets
    const sec = (x) => (x >= 59.95 ? `${Math.floor(Math.round(x) / 60)}:${String(Math.round(x) % 60).padStart(2, "0")}` : `${x.toFixed(x < 10 ? 2 : 1)} s`), tempo = (this.loader.current && engineParams(this.loader.current, this.settings).tempo) || 1;
    return Math.abs(tempo - 1) > 0.004 ? { main: sec((b - a) / tempo), sub: `(${sec(b - a)})` } : { main: sec(b - a), sub: "" };
  }
  /** stop the song before holding A / B to adjust it. Returns whether it was playing */
  pauseForAdjust() { const was = this.player.playing || this.playback.wantPlaying; if (was) { this.playback.halt(); } return was; }
  resumePlay() { this.playback.resume(); }
  renderLoop() {
    if (!this.detailReady) return;
    const dur = this.player.duration || (this.loader.current && this.loader.current.duration) || 0, valid = this.loopValid(), has = !!this.loader.current && dur > 0;
    $("dtA").classList.toggle("set", this.#loopA != null); $("dtB").classList.toggle("set", this.#loopB != null);
    $("dtAVal").textContent = this.#loopA != null ? fmtTimeFine(this.#loopA) : "In";
    $("dtBVal").textContent = this.#loopB != null ? fmtTimeFine(this.#loopB) : "Out";
    $("dtA").disabled = !has; $("dtB").disabled = !has || this.#loopA == null;
    const canAuto = has && !!(this.metro.grid && this.metro.grid.bpm > 0);
    $("dtLoop").disabled = !has || (!valid && !canAuto);
    $("dtLoop").setAttribute("aria-pressed", String(this.#loopOn));
    const len = valid ? this.loopLength(this.#loopA, this.#loopB) : null;
    $("dtLoopVal").textContent = len ? len.main : "Loop";
    $("dtLoopSub").textContent = len ? len.sub : ""; $("dtLoopSub").hidden = !(len && len.sub);
    $("dtLoop").classList.toggle("two", !!(len && len.sub));
    const list = this.prefs.loopsOf(this.loader.current);
    const same = (l) => valid && Math.abs(l.a - this.#loopA) < 0.002 && Math.abs(l.b - this.#loopB) < 0.002;
    $("dtSave").disabled = !valid || list.some(same) || list.length >= 32;
    $("dtHalf").disabled = !valid || (this.#loopB - this.#loopA) / 2 < 0.03;
    $("dtDouble").disabled = !valid || this.#loopA + (this.#loopB - this.#loopA) * 2 > dur + 1e-3;
    $("dtClear").disabled = this.#loopA == null && this.#loopB == null;
    $("dtSnap").setAttribute("aria-pressed", String(this.loopSnap));
    $("dtSnap").disabled = !canAuto;
    $("dtCount").textContent = list.length ? String(list.length) : "";
    const box = $("dtList");
    box.textContent = "";
    if (!list.length) { const e = document.createElement("div"); e.className = "dt-empty"; e.textContent = "No Saved Loops"; box.appendChild(e); }
    list.forEach((l, i) => {
      const row = document.createElement("div"), on = this.#loopOn && same(l);
      row.className = `dt-loop${on ? " on" : ""}`;
      const main = document.createElement("button");
      main.className = "dl-main"; main.setAttribute("aria-pressed", String(on));
      main.innerHTML = `<span data-i18n-skip></span><span class="dl-len"><span></span><small></small></span>`;
      main.firstChild.textContent = `${fmtTimeFine(l.a, 1)} – ${fmtTimeFine(l.b, 1)}`;
      const ll = this.loopLength(l.a, l.b);
      main.lastChild.firstChild.textContent = ll.main; main.lastChild.lastChild.textContent = ll.sub;
      main.onclick = () => this.useLoop(i);
      const num = document.createElement("span"); num.className = "dl-n"; num.textContent = String(i + 1);
      const del = document.createElement("button");
      del.className = "dl-del"; del.setAttribute("aria-label", "Delete this loop");
      del.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>`;
      del.onclick = () => this.deleteLoop(i);
      row.append(num, main, del);
      box.appendChild(row);
    });
    const L = this.#loopA != null || this.#loopB != null ? { a: this.#loopA, b: this.#loopB, on: this.#loopOn } : null;
    this.detail.setLoop(L);
    this.nowBar.waveLoop(valid && dur > 0 ? { a: this.#loopA / dur, b: this.#loopB / dur, on: this.#loopOn } : null);
  }
  /** the current position (landing on the nearest beat when snapping) */
  loopPoint() {
    const pos = this.heardPos(), g = this.loopGrid(), dur = this.player.duration || 0;
    const t = g ? nearestBeat(g, pos, this.metro.offset) : null;
    return Math.min(dur, t != null ? t : pos);
  }
  setLoopA(feel = true) {
    if (!this.loader.current || !this.player.length) return;
    if (feel) haptic("light");
    this.#loopA = Math.round(this.loopPoint() * 1000) / 1000;
    if (this.#loopB != null && this.#loopB - this.#loopA < 0.02) { this.#loopB = null; this.#loopOn = false; }      // the in point moved past the out point: the out point no longer counts
    this.applyLoop();
  }
  setLoopB(feel = true) {
    if (!this.loader.current || !this.player.length || this.#loopA == null) return;
    let b = this.loopPoint();
    const g = this.loopGrid();
    if (b - this.#loopA < 0.02 && g) b = beatAfter(g, this.#loopA, 1, this.metro.offset) ?? b;       // still on the in point's beat: loop one beat
    if (b - this.#loopA < 0.02) { haptic("warning"); return; }                             // the out point must be after the in point
    if (feel) haptic("medium");
    const p = this.rawPos();
    this.#loopB = Math.round(Math.min(b, this.player.duration) * 1000) / 1000; this.#loopOn = true;
    this.applyLoop();
    if (p >= this.#loopB + 0.5) this.playback.seekTo(this.#loopA);                                   // far away (say seeked elsewhere before pressing B): the playback thread will not jump by itself, so jump here
  }
  toggleLoop() {
    if (!this.loader.current || !this.player.length) return;
    if (!this.loopValid()) {
      // no loop yet: loop one bar from the current beat
      const g = this.metro.grid && this.metro.grid.bpm > 0 ? this.metro.grid : null;
      if (!g) return;
      const a = nearestBeat(g, this.heardPos(), this.metro.offset, true), b = a != null ? beatAfter(g, a, g.beatsPerBar || 4, this.metro.offset) : null;
      if (a == null || b == null || b > this.player.duration) { haptic("warning"); return; }
      this.#loopA = Math.round(a * 1000) / 1000; this.#loopB = Math.round(b * 1000) / 1000; this.#loopOn = true;
      haptic("medium"); this.applyLoop();
      return;
    }
    haptic(this.#loopOn ? "light" : "medium");
    const p = this.#loopOn ? this.heardPos() : this.rawPos();
    this.#loopOn = !this.#loopOn;
    this.applyLoop();
    if (this.#loopOn && (p < this.#loopA - 0.05 || p >= this.#loopB)) this.playback.seekTo(this.#loopA);
  }
  scaleLoop(f) {
    if (!this.loopValid()) return;
    const b = this.#loopA + (this.#loopB - this.#loopA) * f;
    if (b - this.#loopA < 0.03 || b > (this.player.duration || 0) + 1e-3) { haptic("warning"); return; }
    haptic("tick");
    const p = this.heardPos();
    this.#loopB = Math.round(b * 1000) / 1000;
    this.applyLoop();
    if (this.#loopOn && p >= this.#loopB + 0.5) this.playback.seekTo(this.#loopA);
  }
  clearLoop(feel = true) {
    if (feel) haptic("light");
    this.#loopA = this.#loopB = null; this.#loopOn = false;
    this.applyLoop();
  }
  storeLoops(t, list) { this.prefs.setLoops(t, list); this.prefs.touched(t); }
  saveLoop() {
    if (!this.loader.current || !this.loopValid()) return;
    haptic("success");
    this.storeLoops(this.loader.current, sanitizeLoops([...this.prefs.loopsOf(this.loader.current), { a: this.#loopA, b: this.#loopB }]).sort((x, y) => x.a - y.a || x.b - y.b));
    this.renderLoop();
  }
  useLoop(i) {
    const l = this.prefs.loopsOf(this.loader.current)[i];
    if (!l || !this.player.length) return;
    if (this.#loopOn && Math.abs(l.a - this.#loopA) < 0.002 && Math.abs(l.b - this.#loopB) < 0.002) { haptic("light"); this.#loopOn = false; this.applyLoop(); return; }      // this one is in use: turn it off
    haptic("medium");
    const p = this.rawPos();
    this.#loopA = l.a; this.#loopB = Math.min(l.b, this.player.duration); this.#loopOn = true;
    this.applyLoop();
    if (p < this.#loopA - 0.05 || p >= this.#loopB) this.playback.seekTo(this.#loopA);
  }
  deleteLoop(i) {
    if (!this.loader.current) return;
    haptic("light");
    const list = [...this.prefs.loopsOf(this.loader.current)];
    list.splice(i, 1);
    this.storeLoops(this.loader.current, list);
    this.renderLoop();
  }
  // the routine for adjusting a point (shared by the long press on the buttons and the markers on the waveform): begin stops the song, to(seconds) moves it (clamping, snapping, haptics), end finishes
  makeAdjust(which, btn, tap) {
    const self = this;
    const get = () => (which === "a" ? this.#loopA : this.#loopB);
    let was = false, hit = false, on = false;
    return {
      begin() {
        if (on || !self.loader.current || !self.player.length) return false;
        was = self.pauseForAdjust();
        if (get() == null) tap(false);                      // not set yet: set it at the current position first, then adjust from there
        if (get() == null) { if (was) self.resumePlay(); return false; }
        haptic("medium");
        on = true; hit = false;
        btn.classList.add("adjust");
        return true;
      },
      to(raw) {
        if (!on) return null;
        const g = self.loopGrid(), dur = self.player.duration || 0, prev = get();
        const lo = which === "a" ? 0 : self.#loopA + ADJ_MIN, hi = which === "a" ? (self.#loopB != null ? self.#loopB - ADJ_MIN : dur) : dur;
        let t = g ? nearestBeat(g, raw, self.metro.offset) : null;
        if (t == null) t = Math.min(hi, Math.max(lo, Math.round(raw * 100) / 100));
        const edge = t <= lo + 1e-6 || t >= hi - 1e-6, out = t < lo - 1e-6 || t > hi + 1e-6;
        if (out || (edge && !g)) { if (!hit) { hit = true; haptic("rigid"); } if (out) return null; } else hit = false;
        if (Math.abs(t - prev) < 1e-4) return null;
        if (!hit && (g || Math.floor(prev / 0.05) !== Math.floor(t / 0.05))) haptic("selection");
        t = Math.round(t * 1000) / 1000;
        if (which === "a") self.#loopA = t; else self.#loopB = t;
        self.renderLoop();
        return t;
      },
      end() {
        if (!on) return;
        on = false;
        btn.classList.remove("adjust");
        self.detail.peek(null);
        haptic("light");
        self.applyLoop();
        self.playback.seekTo(which === "a" ? self.#loopA : Math.max(self.#loopA ?? 0, self.#loopB - 2));
        if (was) self.resumePlay();
      },
    };
  }
  bindAdjust(btn, adj, tap) {
    let st = null, timer = 0, swallowUntil = 0;
    const begin = () => {
      timer = 0;
      if (!st || !adj.begin()) { st = null; return; }
      st.on = true; st.base = adj === this.adjA ? this.#loopA : this.#loopB; st.x0 = st.x;
      this.detail.peek(st.base);
    };
    const move = (x) => { const t = adj.to(st.base + (x - st.x0) / this.detail.px); if (t != null) this.detail.peek(t); };
    const finish = () => {
      clearTimeout(timer); timer = 0;
      const s = st; st = null;
      if (!s || !s.on) return;
      swallowUntil = performance.now() + 500;                // the "click" following the release does not count
      adj.end();
    };
    btn.addEventListener("pointerdown", (e) => {
      if (st && e.isPrimary) finish();                       // a first finger while an earlier hold is still "down": its release never arrived; end it, or the button is dead from then on
      if (btn.disabled || e.button > 0 || st) return;
      st = { id: e.pointerId, x: e.clientX, sx: e.clientX, sy: e.clientY, on: false };
      try { btn.setPointerCapture(e.pointerId); } catch { /* synthetic events / old browsers */ }
      timer = setTimeout(begin, ADJ_HOLD);
    });
    btn.addEventListener("pointermove", (e) => {
      if (!st || e.pointerId !== st.id) return;
      st.x = e.clientX;
      if (!st.on) { if (Math.hypot(e.clientX - st.sx, e.clientY - st.sy) > 10) { clearTimeout(timer); timer = 0; st = null; } return; }      // moved away before the hold completed: does not count
      move(e.clientX);
    });
    btn.addEventListener("pointerup", finish);
    btn.addEventListener("pointercancel", finish);
    btn.addEventListener("contextmenu", (e) => e.preventDefault());      // a long press on Android opens the system menu
    btn.onclick = () => { if (performance.now() < swallowUntil) { swallowUntil = 0; return; } tap(); };
  }
  /** song change / no song: loop off, A and B cleared, the fine waveform switched to this song's (empty until computed) */
  detailTrack(t) {
    if (!this.detailReady) return;
    this.#loopA = this.#loopB = null; this.#loopOn = false;
    this.metro.setLoop();
    this.detail.setTrack(t ? t.duration || 0 : 0);
    this.detail.setPeaks((t && t.detail) || null);
    this.renderLoop();
    if (!t && this.detailOpen()) this.setDetail(false);
  }
  detailOpen() { return document.body.classList.contains("detail-mode") && !document.body.classList.contains("detail-closing"); }
  setDetail(on) {
    on = !!on && !!this.loader.current;
    if (on === this.detailOpen()) return;
    if (on && document.body.classList.contains("list-mode")) this.trackList.setListMode(false);
    this.trackList.closeSortMenu();
    this.tempo.closeKnobMenu(); if (this.panel.quickIsOpen()) this.panel.closeQuick();
    // the knob row shrinks to a strip / grows back: lay the glass out at the larger size first, then once more at the final size when the animation ends (see freezeGlass in glass.js)
    { const r = this.panel.toolbar.getBoundingClientRect(); freezeGlass(this.panel.toolbar, 560, on ? { w: r.width, h: r.height } : null); }
    const body = document.body, el = $("detail");
    clearTimeout(this.detailCloseT);
    body.classList.remove("detail-closed");
    $("nowBar").setAttribute("aria-expanded", String(on));
    el.inert = !on;
    if (on) {
      body.classList.remove("detail-closing");            // tapped open again while closing: carry on opening
      body.classList.add("detail-mode");
      el.hidden = false;
      this.detail.setDuration(this.player.duration || (this.loader.current && this.loader.current.duration) || 0); this.renderLoop();
      this.detail.show(true);
      this.spectrum.wakeSpectrum();
      return;
    }
    // closing: the detail view shrinks back into the top bar (the knob row grows back at the same time), and only when that finishes does the list return, floating up from below
    const done = () => {
      body.classList.remove("detail-mode", "detail-closing");
      el.hidden = true;
      this.detail.show(false);
      body.classList.add("detail-closed");
      this.detailCloseT = setTimeout(() => body.classList.remove("detail-closed"), 600);
      this.spectrum.wakeSpectrum();
      requestAnimationFrame(() => this.trackList.revealCurrent(false));      // back to the list: at the song playing
    };
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) { done(); return; }
    body.classList.add("detail-closing");
    this.detailCloseT = setTimeout(done, DETAIL_OUT);
  }
  /** turn the loop off (in and out points kept) */
  loopOff() { this.#loopOn = false; this.applyLoop(); }
  /** playback jumped to second sec (every seek reports here, see playback.js): past the out point the loop turns itself off, or that part could never be reached */
  seeked(sec) { if (this.#loopOn && this.#loopB != null && sec >= this.#loopB - 0.005) this.loopOff(); }
  /** the loop as it is now, for restoreLoop */
  loopState() { return { a: this.#loopA, b: this.#loopB, on: this.#loopOn }; }
  /** the same song was loaded again (another kind of source, a new sound card), which cleared its loop: put back what loopState gave before the load */
  restoreLoop({ a, b, on }) {
    if (a == null && b == null) return;
    this.#loopA = a; this.#loopB = b; this.#loopOn = on;
    this.applyLoop();
  }
  /** fine waveform: switch to this song's (ready = how much is computed, 0–1) */
  showPeaks(...args) { this.detail.setPeaks(...args); }
  /** fine waveform: this song's length */
  showDuration(sec) { this.detail.setDuration(sec); }
}

DetailView.uses = ["loader","nowBar","panel","playback","spectrum","tempo","trackList"];
DetailView.shares = ["metro","player","prefs","settings"];
