// stem-sheet.js — the "Separate and Export" panel (long-press a song in the list). Three stages:
//   setup   choose a model and which stems to keep (listing whatever the model can output). Already separated with the same model → use the existing result directly
//   busy    separating: music stops first, the screen stays on (Screen Wake Lock, the sanctioned way), with a hint to keep the app in front; can be cancelled
//   result  one waveform per stem with solo / mute; opening a stem shows its own volume, tempo, pitch, formant, EQ and compressor (tempo / pitch / formant add to the overall ones);
//           below are the overall tempo, pitch and formant (all stems change together, so they stay aligned) and the export mode.
//           Export = render the stems that sound (the soloed ones, otherwise the unmuted ones) at their volumes and settings: mixed into one WAV, or one WAV per stem.
//           It can also be closed without exporting
// The separated stems are kept (see stems.js), so opening again later needs no re-separation.
import { DARK } from "../platform/theme.js";
import { BarSlider } from "../widgets/slider.js";
import { haptic } from "../platform/haptics.js";
import { isNative } from "../platform/native.js";
import { ScreenAwake } from "../platform/wake-lock.js";
import { openSave, took } from "../platform/save.js";
import { wavHeader, pcm24 } from "../audio/wav.js";
import { barsFromPeaks, fmtTime, PITCH_RANGE, TEMPO_MIN, TEMPO_MAX, FORMANT_RANGE, EQ_PRESETS, compConfig, knobToSpeed, speedToKnob, speedFloor } from "../core.js";
import { MiniGame } from "./mini-game.js";
import { StemMix } from "./stem-mix.js";
import { note as diagNote } from "../platform/diag.js";
import { STEM_NAMES, decodeAt, nativeFor, nativeOnlyFor } from "./stems.js";
import { t as tr, currentLang } from "../platform/i18n.js";
import { $ } from "../ui/dom.js";
import { trimNum } from "../ui/number-menu.js";

/** ticks on the tempo bar: one short line each at ×0.25, ×0.5, ×2 (×1 is in the middle, where the bar already has a line). The scale is not linear, so the lines show what multiplier a position means */
function speedTicks(host, floor) {
  for (const old of host.querySelectorAll(".bs-tick")) old.remove();
  for (const v of [0.25, 0.5, 2]) {
    if (v <= floor) continue;
    const i = document.createElement("i"); i.className = "bs-tick"; i.style.left = `calc(5px + (100% - 10px) * ${((speedToKnob(v, floor) + 1) / 2).toFixed(4)})`;
    host.append(i);
  }
}
const TRACK_SPEED_MIN = 0.25;                              // the slowest a stem's own tempo goes (the fastest is ×4, like the overall one)
/** position on a stem's own tempo bar (-1..1) → multiplier (on top of the overall one): ×0.25–×4, again ×1 in the middle with each side taking half */
const trackSpeed = (p) => Math.round(knobToSpeed(p, TRACK_SPEED_MIN) * 100) / 100;
const fmtSigned = (v, d = 1) => (Math.abs(v) < 0.005 ? "0" : `${v > 0 ? "+" : ""}${+v.toFixed(d)}`);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const stemLabel = (n) => STEM_NAMES[n] || n;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
/** the sliding background in segmented controls (.seg::before in styles/controls.css): settings-panel.js handles the ones in the page from the start; the ones created here measure themselves */
const placeSeg = (seg) => { const on = seg.querySelector('[aria-checked="true"]'); if (!on || !on.offsetWidth) return; seg.style.setProperty("--sx", `${on.offsetLeft}px`); seg.style.setProperty("--sw", `${on.offsetWidth}px`); };
/**
 * Open / close a stem's own controls under its row: the block grows from nothing to its height while fading in, and the other way round on closing
 * (the row keeps the "open" class until the closing has finished, so the block is still there to shrink). Reduced motion: at once
 */
function unfold(rowEl, more, on) {
  const was = rowEl.classList.contains("open") && more.dataset.want !== "0";
  if (on === was) return;
  more.dataset.want = on ? "1" : "0";
  if (more.anim) { more.anim.onfinish = null; more.anim.cancel(); more.anim = null; }
  const calm = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (on) rowEl.classList.add("open");
  if (calm || typeof more.animate !== "function") { if (!on) rowEl.classList.remove("open"); return; }
  const h = more.offsetHeight, shut = { height: "0px", opacity: 0, paddingBottom: "0px" }, full = { height: `${h}px`, opacity: 1 };
  more.style.overflow = "hidden";
  const a = more.anim = more.animate(on ? [shut, full] : [full, shut], { duration: on ? 320 : 220, easing: on ? "cubic-bezier(.2, .8, .2, 1)" : "cubic-bezier(.4, 0, 1, 1)" });
  a.onfinish = () => { more.anim = null; more.style.overflow = ""; if (!on) rowEl.classList.remove("open"); };
}
const COMP_LEVELS = [["off", "Off"], ["light", "Light"], ["medium", "Medium"], ["heavy", "Heavy"]];
const ICON_PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>', ICON_PAUSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.6v14H7zM13.4 5H17v14h-3.6z" fill="currentColor"/></svg>';

const PEAKS = 600;                                        // how many bins each stem's waveform has

export class StemPanel {
  /**
   * @param {{ stems: import("./stems.js").Stems, player: any, getSettings: () => any,
   *           installed: () => any[],            // installed models (the result of stems.models(), already read by the UI)
   *           pause: () => void,                 // stop the song playing
   *           askNumber?: (spec: any) => void,   // the small "type an exact number" menu (holding a slider); without it the sliders cannot be held
   *           toast: (text: string) => void, openModels: () => void,
   *           onchange?: (track: any) => void }} o   // a separation of this song ended (done, cancelled or failed): what is stored for it may have changed
   * After construction the owner may set panel.onclose (called each time the panel closes).
   */
  constructor(o) {
    Object.assign(this, o);
    this.el = $("stemSheet"); this.back = $("stemBack");
    this.awake = new ScreenAwake();              // the screen stays on while separating
    this.track = null; this.model = null; this.want = new Set(); this.mix = null; this.rows = []; this.exporting = false; this.resume = false; this.prepGen = 0; this.autoT = 0; this.fetching = false; this.sources = new Set(); this.sched = new Set(); this.token = 0; this.mode = "mix";
    const dirty = () => this._dirty();
    // The tempo bar uses the same scale as the main tempo knob (not linear): ×1 in the middle, the left half from the slowest to ×1, the right half from ×1 to ×4, each half the bar;
    // the common ×0.5–×2 takes most of the bar and the extremes are squeezed to the ends. The bar's value is a -1..1 position; _speedOf converts it to a multiplier
    this.speed = new BarSlider($("stSpeed"), { min: -1, max: 1, step: 0, value: 0, def: 0, origin: 0, label: "Speed", format: (v) => `×${this._speedOf(v).toFixed(2)}`, oninput: dirty });
    this.pitch = new BarSlider($("stPitch"), { min: -PITCH_RANGE, max: PITCH_RANGE, step: 0.5, value: 0, def: 0, origin: 0, label: "Pitch", format: (v) => `${fmtSigned(v)}st`, oninput: dirty });
    this.formantOn = true;                              // the switch next to the formant: off means as if not adjusted (the value is kept, so you can compare by toggling)
    $("stFormantOn").onchange = () => { haptic("selection"); this.formantOn = $("stFormantOn").checked; this.formant.disabled = !this.formantOn; this._dirty(); };
    this.formant = new BarSlider($("stFormant"), { min: -FORMANT_RANGE, max: FORMANT_RANGE, step: 0.5, value: 0, def: 0, origin: 0, label: "Formant", format: (v) => `${fmtSigned(v)}st`, oninput: dirty });
    // these three bars can also be held to type an exact number (tempo takes a multiplier, not a bar position)
    const floorNow = () => speedFloor(this.getSettings());
    this.speed.onhold = () => this.askNumber && this.askNumber({ title: `Speed (${trimNum(floorNow())}–${TEMPO_MAX}×)`, unit: "×", min: floorNow(), max: TEMPO_MAX, step: 0.01, def: 1, anchor: this.speed.el,
      get: () => this._speedOf(this.speed.value), set: (v) => this.speed.set(speedToKnob(v, floorNow()), true, false) });
    this._numeric(this.pitch, { label: "Pitch", unit: "st", min: -PITCH_RANGE, max: PITCH_RANGE, step: 0.5, def: 0 });
    this._numeric(this.formant, { label: "Formant", unit: "st", min: -FORMANT_RANGE, max: FORMANT_RANGE, step: 0.5, def: 0 });
    // preview: play / pause; the progress bar can be tapped and dragged
    this.ctx = null; this.out = null; this.playing = false; this.pos = 0; this.dur = 0; this.tick = 0; this.game = null;
    $("stPlay").onclick = () => this.togglePlay();
    this._paintPlay();
    const seek = $("stSeek"), at = (e) => { const r = seek.getBoundingClientRect(); return clamp((e.clientX - r.left) / Math.max(1, r.width), 0, 1); };
    seek.addEventListener("pointerdown", (e) => { if (!this.dur) return; try { seek.setPointerCapture(e.pointerId); } catch { /* synthetic event */ } this.dragging = true; this._paintPos(at(e) * this.dur); });
    seek.addEventListener("pointermove", (e) => { if (this.dragging) this._paintPos(at(e) * this.dur); });
    const drop = (e) => { if (!this.dragging) return; this.dragging = false; this.seek(at(e) * this.dur); };
    seek.addEventListener("pointerup", drop); seek.addEventListener("pointercancel", () => { this.dragging = false; this._paintPos(this._now()); });
    // by keyboard: arrows 5 s, Page Up / Down 30 s, Home / End
    seek.addEventListener("keydown", (e) => {
      const step = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5, PageDown: -30, PageUp: 30 }[e.key], to = e.key === "Home" ? 0 : e.key === "End" ? this.dur : step ? this._now() + step : null;
      if (to == null || !this.dur) return;
      e.preventDefault(); this.seek(clamp(to, 0, this.dur));
    });
    $("stClose").onclick = () => this.close();
    $("stNext").onclick = () => { haptic("light"); this._unhold(); this._showResult(); };
    this.back.onclick = () => { if (this.stage !== "busy" || this.held) this.close(); };
    $("stGo").onclick = () => (this.stage === "setup" ? this.start() : this.stage === "result" ? this.export() : null);
    for (const b of $("stMode").querySelectorAll("[data-v]")) b.onclick = () => { haptic("selection"); this.mode = b.dataset.v; this._renderMode(); };
    DARK.addEventListener("change", () => this._drawAll());
    new ResizeObserver(() => this._drawAll()).observe($("stTracks"));
  }
  /** position on the overall tempo bar (-1..1) → multiplier. The slowest value is the same as the main knob's (lower with "Very slow speeds" on in settings) */
  _speedOf(p) { return Math.round(knobToSpeed(p, speedFloor(this.getSettings())) * 100) / 100; }
  get isOpen() { return this.el.classList.contains("open"); }
  get stage() { return this.el.dataset.stage; }
  _stage(s) {
    this.el.dataset.stage = s;
    $("stGo").hidden = s === "busy"; $("stGo").textContent = s === "result" ? "Export WAV" : "Separate";
    $("stClose").textContent = s === "result" ? "Done" : "Cancel";
  }
  _renderMode() { for (const b of $("stMode").querySelectorAll("[data-v]")) b.setAttribute("aria-checked", String(b.dataset.v === this.mode)); $("stMode").dispatchEvent(new Event("seg-change")); }

  async open(track) {
    if (this.exporting) return;
    const models = this.installed();
    if (!models.length) { this.openModels(); this.toast("Install a model first"); return; }
    this.track = track; this.token++; this._unhold();
    this.infoText = track.artist || "";
    $("stTitle").textContent = track.title; $("stInfo").classList.remove("shine"); $("stInfo").textContent = this.infoText;
    const th = $("stThumb"); th.style.backgroundImage = track.thumb ? `url("${track.thumb}")` : ""; th.classList.toggle("has", !!track.thumb);
    const s = this.getSettings(), have = await this.stems.info(track.key).catch(() => null);
    this.model = models.find((m) => m.id === (have ? have.model : s.stemModel)) || models[0];
    this.have = have;
    speedTicks($("stSpeed"), speedFloor(s));
    this._stage("setup"); this._renderSetup(); this.mode = "mix"; this._renderMode(); this.speed.set(0, false); this.pitch.set(0, false); this.formant.set(0, false); this.formantOn = true; $("stFormantOn").checked = true; this.formant.disabled = false;
    this.back.hidden = false; this.el.inert = false; this.el.setAttribute("aria-hidden", "false");
    requestAnimationFrame(() => this.el.classList.add("open"));
  }
  close() {
    if (this.stage === "busy" && !this.held) { this.fakeStop = this.stopAsked = true; this.stems.cancel(); return; }       // "Cancel" during separation = stop; after stopping, go back to step one (stopAsked: the song is still being read, so there is no job to cancel yet)
    this._unhold();
    this._stopPlay(true);
    this.token++; this.exporting = false; this.fetching = false; this.prepGen++; this.el.classList.remove("busy");
    if (this.game) this.game.quiet();                                // the circling animation after winning the mini-game: stop it when the panel closes
    if (this.mix) { this.mix.destroy(); this.mix = null; }
    this.el.classList.remove("open"); this.el.inert = true; this.el.setAttribute("aria-hidden", "true"); this.back.hidden = true;
    this.rows = []; $("stTracks").replaceChildren();
    if (this.onclose) this.onclose();
  }

  // ---------------------------------------------------------------- step one
  _stemsOf(m) { return m.residual ? [...m.stems, m.residual] : m.stems; }
  _renderSetup() {
    const box = $("stModels"), models = this.installed();
    box.replaceChildren();
    for (const m of models) {
      const row = el("button", "row action md-row"); row.setAttribute("role", "radio"); row.setAttribute("aria-checked", String(m === this.model));
      row.innerHTML = '<svg class="md-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
      const main = el("span", "md-main"), name = el("span", "", m.name); name.dataset.i18nSkip = "";
      const sub = el("small", "", this._stemsOf(m).map((n) => tr(stemLabel(n))).join(" · ")); sub.dataset.i18nSkip = "";
      main.append(name, sub); row.append(main);
      row.onclick = () => { haptic("selection"); this.model = m; this._renderSetup(); };
      box.append(row);
    }
    const names = this._stemsOf(this.model), chips = $("stStems");
    this.want = new Set(names.filter((n) => !this.want.size || this.want.has(n)));
    if (!this.want.size) this.want = new Set(names);
    chips.replaceChildren();
    for (const n of names) {
      const c = el("button", "chip", stemLabel(n)); c.setAttribute("aria-pressed", String(this.want.has(n)));
      c.onclick = () => { haptic("selection"); if (this.want.has(n)) { if (this.want.size > 1) this.want.delete(n); } else this.want.add(n); c.setAttribute("aria-pressed", String(this.want.has(n))); this._renderReuse(); };
      chips.append(c);
    }
    this._renderReuse();
  }
  /** whether an existing result can be used directly: the same model, and every stem wanted was stored at the time (batch separation with "save space" stores only the vocals) */
  _canReuse() { return !!this.have && this.have.model === this.model.id && [...this.want].every((n) => this.have.stems.includes(n)); }
  _renderReuse() {
    const reuse = this._canReuse();
    $("stGo").textContent = reuse ? "View Stems" : "Separate";
    $("stSetupNote").textContent = reuse ? "This song has already been separated with this model; the result can be used directly." : this.have ? "Separating again replaces this song’s existing stems." : "";
  }

  // ---------------------------------------------------------------- step two
  async start() {
    const t = this.track, m = this.model, token = this.token;
    if (!t || !m) return;
    if (this._canReuse() && !globalThis.__playerFakeSep) { await this._showResult(); return; }
    if (this.stems.busy) { this.toast("Busy with another song; please wait"); return; }
    if (nativeOnlyFor(m, t.file) && !globalThis.__playerFakeSep) { haptic("error"); this.toast("This model can only process songs opened from a folder"); return; }
    haptic("light");
    this.pause();
    diagNote(`separation start, model ${m.id}, song length ${Math.round(t.duration || 0)} s`);
    this._unhold();
    this._stage("busy"); this._progress("stProgress", 0); $("stBusyNote").textContent = tr("Reading the song…");
    if (!this.game) this.game = new MiniGame($("stGame")); else this.game.reset();
    this.stopAsked = false;
    await this.awake.set(true);
    try {
      const channels = nativeFor(m, t.file) ? [] : await decodeAt(t.file, m.sampleRate);      // on the native side the song is decoded there
      if (token !== this.token) return;
      let last = 0, lastEta = 0, left = 0;
      const res = this.stopAsked ? "stopped" : globalThis.__playerFakeSep ? await this._fakeSeparate(token) : await this.stems.separate({ key: t.key, modelId: m.id, channels, sampleRate: m.sampleRate, file: t.file, onProgress: (g) => {
        const now = performance.now(); if (now - last < 200) return; last = now;
        // recompute the estimated time left only once a second (recomputing after every block makes the number jump around); the percentage moves as usual
        if (now - lastEta >= 1000) { lastEta = now; left = g.pct > 0.03 ? (g.sec / g.pct) * (1 - g.pct) : 0; }
        this._progress("stProgress", g.pct * 100); $("stBusyNote").textContent = `${Math.floor(g.pct * 100)}%${left >= 1 ? ` · ~${fmtTime(left)}` : ""}`;
      } });
      await this.awake.set(false);
      this.onchange?.(t);
      if (token !== this.token) return;
      diagNote(`separation end: ${res}`);
      if (res !== "done") { this.have = null; this._stage("setup"); this._renderSetup(); this.toast("Cancelled"); return; }
      haptic("success");
      this.have = await this.stems.info(t.key);
      // finished while the user is still playing the game below: leave the game, say "Task completed" at the top, and show the result after "Next" is tapped
      if (this.game && this.game.playing) { this.held = true; this.el.classList.add("held"); $("stDone").hidden = false; $("stClose").textContent = "Done"; return; }
      await this._showResult();
    } catch (err) {
      await this.awake.set(false);
      this.onchange?.(t);
      if (token !== this.token) return;
      diagNote(`separation failed: ${err && err.message ? err.message : err}`);
      haptic("error"); this.have = null; this._stage("setup"); this._renderSetup(); $("stSetupNote").textContent = tr("Separation failed");
      console.warn("[stems]", err);
    }
  }
  _unhold() { this.held = false; this.el.classList.remove("held"); $("stDone").hidden = true; }
  /** for tests (?fakesep=1 in the URL): no model is run, the progress bar takes eight seconds and then counts as done, keeping stems separated earlier. Used to look at UI changes without draining the battery */
  async _fakeSeparate(token) {
    this.fakeStop = false;
    for (let i = 1; i <= 40; i++) {
      await new Promise((r) => setTimeout(r, 200));
      if (token !== this.token || this.fakeStop) return "stopped";
      this._progress("stProgress", i * 2.5); $("stBusyNote").textContent = `${Math.round(i * 2.5)}% · ~${fmtTime((40 - i) * 0.2)}`;
    }
    return "done";
  }
  /** the hint line at the bottom of the result page (normal text). The line while processing / exporting: see _progress */
  _note(text) { this._infoBack(); $("stNote").textContent = text; }
  /** restore the line under the title to its normal text (artist · duration) */
  _infoBack() { const i = $("stInfo"); if (i.classList.contains("shine")) { i.classList.remove("shine"); i.textContent = this.infoText || ""; } }
  _progress(id, pct) {
    // "Processing" on the result page draws no progress bar: one line "Rendering audio…" with a light sweeping across the text (like "Analysing…" on the main screen), followed by a percentage
    // written in the line under the title (normally "artist · duration"): that line is always there, so changing its text does not push anything below it
    if (id === "stExProgress") { const n = $("stInfo"); n.classList.add("shine"); n.textContent = `${tr("Rendering audio…")}${pct >= 1 && pct < 100 ? ` ${Math.floor(pct)}%` : ""}`; $("stExProgress").hidden = true; $("stNote").textContent = ""; return; } const p = $(id); p.hidden = false; p.firstElementChild.style.width = `${Math.max(0, Math.min(100, pct))}%`; }

  // ---------------------------------------------------------------- step three
  async _showResult() {
    const t = this.track, token = this.token, info = this.have, names = info.stems.filter((n) => this.want.has(n));
    this._stage("result"); this._note(""); $("stExProgress").hidden = true;
    this._stopPlay(true);
    if (this.mix) this.mix.destroy();
    // the stems' audio is not read in whole: preview and export both take it section by section (see stem-mix.js), so even a 35-minute song takes only a few tens of MB
    const mix = (this.mix = new StemMix({ stems: this.stems, key: t.key, info, wasm: this.player.wasm || null }));
    this.rows = [];
    diagNote(`open stem result, ${Math.round(info.length / info.sampleRate)} s, ${info.stems.length} stems`);
    const box = $("stTracks"); box.replaceChildren();
    const floor = speedFloor(this.getSettings());
    for (const name of (names.length ? names : info.stems)) {
      const row = { name, index: info.stems.indexOf(name), gain: 0, muted: false, solo: false, speed: 0, pitch: 0, formant: 0, formantOn: true, eq: "flat", comp: "off", gainNode: null, peaks: new Float32Array(PEAKS), el: el("div", "st-track") };
      const head = el("div", "st-head"), open = el("button", "st-open"), label = el("span", "st-name", stemLabel(name)), cv = el("canvas");
      // a vertical line on the waveform: where the preview is (moved by _paintPos)
      const waveBox = el("span", "st-wave"), ph = el("i", "st-ph"); waveBox.append(cv, ph); row.ph = ph;
      open.setAttribute("aria-expanded", "false"); open.append(label, waveBox);
      const solo = el("button", "st-flag stem-solo", "S"), mute = el("button", "st-flag stem-mute", "M");
      solo.setAttribute("aria-label", "Solo"); mute.setAttribute("aria-label", "Mute"); solo.setAttribute("aria-pressed", "false"); mute.setAttribute("aria-pressed", "false");
      solo.onclick = () => { haptic("selection"); row.solo = !row.solo; solo.setAttribute("aria-pressed", String(row.solo)); this._audible(); };
      mute.onclick = () => { haptic("selection"); row.muted = !row.muted; mute.setAttribute("aria-pressed", String(row.muted)); this._audible(); };
      head.append(open, solo, mute);
      // opening a stem: its own volume, tempo, pitch, formant, EQ, compressor. Tempo / pitch / formant are added on top of the overall ones. Every bar can be held to type an exact number
      const more = el("div", "st-more"), mk = () => { const d = el("div"); more.append(d); return d; }, dirty = () => this._dirty();
      row.slider = new BarSlider(mk(), { min: -24, max: 12, step: 0.5, value: 0, def: 0, origin: 0, label: "Volume", format: (v) => `${fmtSigned(v)} dB`, oninput: (v) => { row.gain = v; this._draw(row); this._audible(); } });
      this._numeric(row.slider, { label: "Volume", unit: "dB", min: -24, max: 12, step: 0.5, def: 0 });
      const sp = new BarSlider(mk(), { min: -1, max: 1, step: 0, value: 0, def: 0, origin: 0, label: "Speed", format: (v) => `×${trackSpeed(v).toFixed(2)}`, oninput: (v) => { row.speed = v; dirty(); } });
      speedTicks(sp.el, TRACK_SPEED_MIN);
      this._numeric(sp, { label: "Speed", unit: "×", min: TRACK_SPEED_MIN, max: 4, step: 0.01, def: 1, get: () => trackSpeed(sp.value), set: (v) => sp.set(speedToKnob(v, TRACK_SPEED_MIN), true, false) });
      const pi = new BarSlider(mk(), { min: -12, max: 12, step: 0.5, value: 0, def: 0, origin: 0, label: "Pitch", format: (v) => `${fmtSigned(v)}st`, oninput: (v) => { row.pitch = v; dirty(); } });
      this._numeric(pi, { label: "Pitch", unit: "st", min: -12, max: 12, step: 0.5, def: 0 });
      // formant: a switch to the right of the slider (like the main formant control); off leaves this stem's formant untouched, keeping the value
      const foLine = el("div", "st-fx"), foBox = el("div"), foSw = el("label", "switch"), foCb = el("input"); foCb.type = "checkbox"; foCb.checked = true; foCb.setAttribute("aria-label", "Formant");
      foSw.append(foCb, el("span")); foLine.append(foBox, foSw); more.append(foLine);
      const fo = new BarSlider(foBox, { min: -12, max: 12, step: 0.5, value: 0, def: 0, origin: 0, label: "Formant", format: (v) => `${fmtSigned(v)}st`, oninput: (v) => { row.formant = v; dirty(); } });
      foCb.onchange = () => { haptic("selection"); row.formantOn = foCb.checked; fo.disabled = !row.formantOn; dirty(); };
      this._numeric(fo, { label: "Formant", unit: "st", min: -12, max: 12, step: 0.5, def: 0 });
      const pick = (title, options, get, set) => {
        const line = el("div", "row st-pick"), seg = el("span", "seg"); seg.setAttribute("role", "radiogroup"); seg.setAttribute("aria-label", title);
        const paint = () => { for (const b of seg.children) b.setAttribute("aria-checked", String(b.dataset.v === get())); placeSeg(seg); };
        for (const [v, text] of options) { const b = el("button", "", text); b.setAttribute("role", "radio"); b.dataset.v = v; b.onclick = () => { haptic("selection"); set(v); paint(); dirty(); }; seg.append(b); }
        line.append(el("span", "", title), seg); more.append(line); paint();
      };
      pick("Equalizer", EQ_PRESETS.map((p) => [p.id, p.id === "flat" ? "Off" : p.name]), () => row.eq, (v) => { row.eq = v; });      // "flat" means no change: here it is simply called "Off"
      pick("Compressor", COMP_LEVELS, () => row.comp, (v) => { row.comp = v; });
      open.onclick = () => {
        haptic("light");
        const on = !(row.el.classList.contains("open") && more.dataset.want !== "0");
        for (const r of this.rows) if (r !== row) { unfold(r.el, r.el.querySelector(".st-more"), false); r.el.querySelector(".st-open").setAttribute("aria-expanded", "false"); }
        unfold(row.el, more, on); open.setAttribute("aria-expanded", String(on));
        if (on) for (const sg of more.querySelectorAll(".seg")) placeSeg(sg);
      };
      row.cv = cv; row.el.append(head, more); box.append(row.el); this.rows.push(row);
    }
    speedTicks($("stSpeed"), floor);
    this.peakMax = 1e-6;
    this._syncParams();
    this.pos = 0; this.dur = mix.duration; this._paintPos(0);
    this.infoText = [t.artist, fmtTime(info.length / info.sampleRate)].filter(Boolean).join(" · ");
    $("stInfo").classList.remove("shine"); $("stInfo").textContent = this.infoText;
    requestAnimationFrame(() => this._drawAll());
    this._loadPeaks(token);
    // read the first section ahead (stems without adjustments only need reading, which is fast), so pressing play sounds right away
    this._prepare(true);
  }
  /** waveform: drawn as the stems are read block by block (no waiting for the whole song, and no keeping it all in memory) */
  async _loadPeaks(token) {
    const info = this.have, mix = this.mix, per = info.length / PEAKS, full = 32768 / info.scale;      // what stored number full scale corresponds to (half for stems stored with headroom)
    let drawn = 0;
    try {
      await this.stems.eachBlock(this.track.key, (k, pcm, count, at) => {
        if (token !== this.token || mix !== this.mix) return false;
        for (const r of this.rows) {
          const peaks = r.peaks;
          for (let ch = 0; ch < 2; ch++) {
            const o = (r.index * 2 + ch) * count;
            for (let j = 0; j < count; j += 3) {                    // look at every third value: enough for a waveform, three times faster
              const v = pcm[o + j], a = v < 0 ? -v : v, b = Math.min(PEAKS - 1, Math.floor((at + j) / per));
              if (a > peaks[b] * full) peaks[b] = a / full;
            }
          }
        }
        if (k - drawn >= 24 || k === info.blocks - 1) { drawn = k; this._peakScale(); this._drawAll(); }
      }, info);
    } catch { /* cannot be read: the waveform stays empty, preview is unaffected */ }
  }
  // all stems' waveforms are drawn at the same scale (the loudest stem almost fills it), so you can see which stem is loud and which quiet
  _peakScale() { let m = 1e-6; for (const r of this.rows) for (let i = 0; i < r.peaks.length; i++) if (r.peaks[i] > m) m = r.peaks[i]; this.peakMax = m; }
  _drawAll() { for (const r of this.rows) this._draw(r); }
  _draw(r) {
    const cv = r.cv, w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const g = cv.getContext("2d"), n = Math.max(8, Math.floor(w / 3)), bars = barsFromPeaks(r.peaks, n), k = 10 ** (r.gain / 20);
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    g.fillStyle = getComputedStyle(this.el).getPropertyValue("--tint").trim() || "#0a84ff";
    for (let i = 0; i < n; i++) { const a = Math.min(1, (bars[i] / this.peakMax) * k * 0.95), bh = Math.max(1.5, a * h); g.fillRect((i * w) / n, (h - bh) / 2, Math.max(1, w / n - 1), bh); }
  }
  /** holding a slider: type an exact number (with the small menu used by the main knobs). get / set omitted = the slider's value is the number */
  _numeric(slider, { label, unit, min, max, step, def, get, set }) {
    if (!this.askNumber) return;
    slider.onhold = () => {
      const wide = currentLang() === "zh";       // Chinese text takes full-width brackets
      this.askNumber({ title: `${tr(label)}${wide ? "（" : " ("}${trimNum(min)} – ${trimNum(max)}${unit === "×" ? "" : ` ${unit}`}${wide ? "）" : ")"}`, unit, min, max, step, def, anchor: slider.el,
        get: get || (() => slider.value), set: set || ((v) => slider.set(v, true, false)) });
    };
  }

  // ---------------------------------------------------------------- per-stem parameters → section mixing (stem-mix.js)
  /** parameters a stem actually uses = the overall ones + its own */
  _params(r) {
    const tempo = clamp(Math.round(this._speedOf(this.speed.value) * trackSpeed(r.speed) * 100) / 100, TEMPO_MIN, TEMPO_MAX), pitch = clamp(this.pitch.value + r.pitch, -PITCH_RANGE, PITCH_RANGE), formant = clamp((this.formantOn ? this.formant.value : 0) + (r.formantOn ? r.formant : 0), -FORMANT_RANGE, FORMANT_RANGE);
    const eq = EQ_PRESETS.find((x) => x.id === r.eq);
    return { tempo, pitch, formant, eq: r.eq !== "flat" && eq ? eq.gains : null, comp: r.comp === "off" ? null : compConfig({ compOn: true, comp: r.comp }) };
  }
  _syncParams() { let changed = false; for (const r of this.rows) changed = this.mix.setParams(r.name, this._params(r)) || changed; return changed; }
  /**
   * When a parameter that changes the sound (tempo / pitch / formant / EQ / compressor) changes: stop the preview if it is playing;
   * if nothing else changes for a second, process the current section automatically (a loading animation on the waveforms of the affected stems), and resume what was playing
   */
  _dirty() {
    if (!this.mix) return;
    const f = this.dur ? this._now() / this.dur : 0, was = this.playing || this.resume;
    if (this.playing) this._stopPlay(false);
    this.mix.cancel(); this.prepGen++;
    this._rendering(null);
    this._syncParams();
    this.dur = this.mix.duration; this.pos = Math.min(this.dur, f * this.dur); this._paintPos(this.pos);
    this.resume = was; this._paintPlay();
    $("stExProgress").hidden = true; this._note("");
    clearTimeout(this.autoT);
    this.autoT = setTimeout(() => this._prepare(false), 1000);
  }
  _rendering(names) { for (const r of this.rows) r.el.classList.toggle("rendering", !!names && names.has(r.name)); }
  _segAt(sec) { return Math.max(0, Math.min(this.mix.segments - 1, Math.floor((sec * this.mix.rate) / this.mix.segLen))); }
  /** prepare section j of every stem. show: show the loading animation and progress for the stems being waited on. Returns true when ready; false if parameters changed again / the panel closed meanwhile */
  async _fetch(j, show) {
    const mix = this.mix, gen = this.prepGen, token = this.token;
    const todo = this.rows.filter((r) => mix.heavy(r.name) && !mix.has(r.name, j));
    if (show && todo.length) { this._rendering(new Set(todo.map((r) => r.name))); this._progress("stExProgress", 0); }
    let done = 0;
    try {
      for (const r of this.rows) {
        const heavy = todo.includes(r);
        await mix.segment(r.name, j, heavy && show ? (pct) => { if (gen === this.prepGen) this._progress("stExProgress", ((done + pct / 100) / todo.length) * 100); } : null);
        if (token !== this.token || mix !== this.mix || gen !== this.prepGen) return false;
        if (heavy) { done++; if (show) r.el.classList.remove("rendering"); }
      }
    } catch (err) {
      if (token !== this.token || mix !== this.mix || gen !== this.prepGen) return false;
      if (show) { this._rendering(null); $("stExProgress").hidden = true; this._note(tr("Processing failed")); }
      console.warn("[stems]", err);
      return false;
    }
    if (show && todo.length) { this._rendering(null); $("stExProgress").hidden = true; this._note(""); }
    return true;
  }
  /** prepare the section at the current position; if this.resume is set, start playing once ready. quiet: no progress shown (reading the first section on open) */
  async _prepare(quiet) {
    clearTimeout(this.autoT); this.autoT = 0;
    if (!this.mix || this.exporting) return;
    const gen = ++this.prepGen;
    const ok = await this._fetch(this._segAt(this.pos), !quiet);
    if (!ok || gen !== this.prepGen) return;
    if (this.resume) { this.resume = false; this._start(); }
  }

  // ---------------------------------------------------------------- preview
  /** the stems that sound: the soloed ones when any is soloed, otherwise those not muted. Preview and export both go by this */
  _heard() { const anySolo = this.rows.some((r) => r.solo); return this.rows.filter((r) => (anySolo ? r.solo : !r.muted)); }
  /** apply _heard to the rows (the others are dimmed) and to the preview playing: volume, mute and solo changes take effect at once */
  _audible() {
    const heard = new Set(this._heard());
    for (const r of this.rows) {
      const on = heard.has(r);
      r.el.classList.toggle("muted", !on);
      if (r.gainNode && this.ctx) r.gainNode.gain.setTargetAtTime(on ? 10 ** (r.gain / 20) : 0, this.ctx.currentTime, 0.015);
    }
  }
  _now() { return this.playing && this.ctx ? Math.max(0, Math.min(this.dur, this.p0 / this.mix.rate + (this.ctx.currentTime - this.t0))) : this.pos; }
  _paintPos(sec) {
    const f = this.dur ? clamp(sec / this.dur, 0, 1) : 0;
    $("stSeek").firstElementChild.style.width = `${f * 100}%`; $("stSeek").setAttribute("aria-valuenow", String(Math.round(f * 100)));
    $("stTime").textContent = `${fmtTime(sec)} / ${fmtTime(this.dur)}`;
    // the indicator on each stem's waveform: computed from that stem's own length (a stem with its own tempo has a different length)
    if (this.mix) for (const r of this.rows) if (r.ph) { const d = this.mix.length(r.name) / this.mix.rate; r.ph.style.left = `${(d ? clamp(sec / d, 0, 1) : 0) * 100}%`; r.ph.hidden = !(sec > 0.01 || this.playing); }
  }
  _paintPlay() { const b = $("stPlay"), on = this.playing || this.resume; b.innerHTML = on ? ICON_PAUSE : ICON_PLAY; b.setAttribute("aria-label", tr(on ? "Pause" : "Play")); }
  togglePlay() {
    if (!this.mix || this.exporting) return;
    haptic("light");
    if (this.playing || this.resume) {                    // playing, or waiting to play once processing finishes: stop
      this.pos = this._now(); this.resume = false; this._stopPlay(false); this._paintPos(this.pos); return;
    }
    this.pause();
    // open the audio device within the finger's tap (iOS requires it). Same sample rate as the stems, so sections queued back to back land exactly on samples and the seams never shift
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      try { this.ctx = new AC({ sampleRate: this.mix.rate }); } catch { this.ctx = new AC(); }
      this.out = this.ctx.createGain(); this.out.connect(this.ctx.destination);
    }
    this.out.gain.value = window.__playerMuted ? 0 : 1;
    this.ctx.resume().catch(() => { /* the device is refused: carry on, only without sound */ });
    this.resume = true; this._paintPlay();
    this._prepare(false);
  }
  /** start playing (the section at the current position is ready) */
  _start() {
    const mix = this.mix, sr = mix.rate, seg = mix.segLen;
    if (!this.ctx) return;
    this.dur = mix.duration;
    if (this.pos >= this.dur - 0.02) this.pos = 0;
    const p0 = Math.round(this.pos * sr), j = Math.floor(p0 / seg);
    if (!this.rows.every((r) => mix.has(r.name, j))) { this.resume = true; this._prepare(false); return; }
    this._stopPlay(false);
    this.p0 = p0; this.t0 = this.ctx.currentTime + 0.08;         // sample p0 of the output timeline sounds at time t0
    for (const r of this.rows) { r.gainNode = this.ctx.createGain(); r.gainNode.gain.value = 0; r.gainNode.connect(this.out); }
    this.sched = new Set(); this.sources = new Set();
    this._schedule(j);
    this.playing = true; this._audible(); this._paintPlay();
    clearInterval(this.tick);
    this.tick = setInterval(() => this._tick(), 250);
  }
  /** queue section j: one source per stem, starting on exact samples, so sections join exactly */
  _schedule(j) {
    const mix = this.mix, sr = mix.rate, seg = mix.segLen, start = j * seg;
    for (const r of this.rows) {
      const ch = mix.peek(r.name, j);
      if (!ch || !ch[0].length) continue;
      const off = Math.max(0, this.p0 - start);
      if (off >= ch[0].length) continue;
      // reuse the buffers of finished sections (_recycle): otherwise they wait for the browser's garbage collection, WebKit collects late, and a few minutes of playback pile up hundreds of MB
      const pool = this.pool || (this.pool = []), at = pool.findIndex((b) => b.length === ch[0].length && b.sampleRate === sr);
      const buf = at >= 0 ? pool.splice(at, 1)[0] : new AudioBuffer({ length: ch[0].length, numberOfChannels: 2, sampleRate: sr });
      buf.copyToChannel(ch[0], 0); buf.copyToChannel(ch[1] || ch[0], 1);
      const src = this.ctx.createBufferSource(); src.buffer = buf; src.connect(r.gainNode);
      src.start(this.t0 + Math.max(0, start - this.p0) / sr, off / sr);
      this.sources.add(src); src.onended = () => { this.sources.delete(src); try { src.disconnect(); } catch { /* already disconnected */ } this._recycle(buf); };
    }
    this.sched.add(j);
  }
  /** a section finished (or was stopped): keep its buffers for later sections. Keep at most "stems × 2", drop the rest */
  _recycle(buf) { const pool = this.pool || (this.pool = []); if (buf && pool.length < this.rows.length * 2) pool.push(buf); }
  _tick() {
    if (!this.playing) return;
    const mix = this.mix, sr = mix.rate, seg = mix.segLen, now = this._now();
    if (now >= this.dur - 0.02) { this._stopPlay(false); this.pos = 0; this._paintPos(0); return; }
    if (!this.dragging) this._paintPos(now);
    const next = Math.floor((now * sr) / seg) + 1;
    if (next >= mix.segments || this.sched.has(next)) return;
    // next section: start preparing as soon as this one begins (stems through the engine take a while), queue it when ready; if it is not ready near the end, wait at the seam (it continues by itself when ready)
    if (this.rows.every((r) => mix.has(r.name, next))) { this._schedule(next); return; }
    if (!this.fetching) { this.fetching = true; this._fetch(next, false).then(() => { this.fetching = false; }); }
    if ((next * seg) / sr - now < 0.2) { this._stopPlay(false); this.pos = (next * seg) / sr; this.resume = true; this._paintPlay(); this._prepare(false); }
  }
  seek(sec) {
    const was = this.playing || this.resume;
    if (this.playing) this._stopPlay(false);
    this.pos = clamp(sec, 0, this.dur); this._paintPos(this.pos);
    this.resume = was; this._paintPlay();
    this._prepare(!was);
  }
  /** stop the preview. release = the panel closed: release the audio device too */
  _stopPlay(release) {
    clearInterval(this.tick); this.tick = 0;
    if (this.sources) for (const src of this.sources) { src.onended = null; try { src.stop(); } catch { /* not started yet / already stopped */ } try { src.disconnect(); } catch { /* already disconnected */ } if (!release) this._recycle(src.buffer); }
    this.sources = new Set(); this.sched = new Set();
    for (const r of this.rows) if (r.gainNode) { try { r.gainNode.disconnect(); } catch { /* already disconnected */ } r.gainNode = null; }
    this.playing = false;
    if (release) { this.resume = false; this.pos = 0; clearTimeout(this.autoT); this.autoT = 0; this.pool = []; if (this.ctx) { try { this.ctx.close(); } catch { /* already closed */ } this.ctx = null; this.out = null; } }
    this._paintPlay();
  }

  // ---------------------------------------------------------------- export
  async export() {
    const mix = this.mix, t = this.track, token = this.token;
    if (!mix || this.exporting) return;
    const rows = this._heard();
    if (!rows.length) { this._note(tr("All stems are muted")); return; }
    haptic("light");
    if (this.playing) this.pos = this._now();
    this.resume = false; this._stopPlay(false); clearTimeout(this.autoT); this.autoT = 0; this.prepGen++;
    this._rendering(null);
    const began = performance.now();
    diagNote(`stem export start, ${rows.length} stems, ${this.mode}, song length ${Math.round(mix.duration)} s`);
    this.exporting = true; this.el.classList.add("busy"); this._progress("stExProgress", 0);
    const gTempo = this._speedOf(this.speed.value), gPitch = this.pitch.value, gFormant = this.formantOn ? this.formant.value : 0, sr = mix.rate, seg = mix.segLen;
    const safe = t.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 80);
    const tag = [Math.abs(gTempo - 1) < 0.005 ? "" : `×${gTempo.toFixed(2)}`, gPitch ? `${fmtSigned(gPitch)}st` : "", gFormant ? `F${fmtSigned(gFormant)}` : ""].filter(Boolean).map((x) => ` ${x}`).join("");
    // section by section: take each stem's section → multiply by its volume (summed for a single mixed file) → convert to 24-bit and append to the file. The whole song is never in memory at once
    const write = async (group, name) => {
      const total = Math.max(...group.map((r) => mix.length(r.name))), segs = Math.ceil(total / seg);
      const file = await openSave(name, "audio/wav");
      await file.write(new Uint8Array(wavHeader(2, total, sr)));
      for (let j = 0; j < segs; j++) {
        const n = Math.min(seg, total - j * seg), acc = [new Float32Array(n), new Float32Array(n)];
        for (let i = 0; i < group.length; i++) {
          const r = group[i], k = 10 ** (r.gain / 20), ch = await mix.segment(r.name, j, (pct) => this._progress("stExProgress", (((j + (i + pct / 100) / group.length) / segs) * 96 * (unit.w)) + unit.base));
          if (token !== this.token) return null;
          for (let c = 0; c < 2; c++) { const src = ch[c] || ch[0], dst = acc[c], m = Math.min(n, src.length); for (let x = 0; x < m; x++) dst[x] += src[x] * k; }
        }
        await file.write(pcm24(acc));                           // write each section as soon as it is computed: the whole song is never in memory at once
        this._progress("stExProgress", ((j + 1) / segs) * 96 * unit.w + unit.base);
        if (segs > 1) await new Promise((res) => setTimeout(res, 0));       // long songs: let the UI breathe between sections
      }
      return await file.end();
    };
    const unit = { w: 1, base: 0 };
    try {
      let saved = true;
      if (this.mode === "each") {
        for (let i = 0; i < rows.length; i++) {
          unit.w = 1 / rows.length; unit.base = (i / rows.length) * 96;
          const res = await write([rows[i]], `${safe} (${tr(stemLabel(rows[i].name))}${tag}).wav`);
          if (res === null || token !== this.token) return;
          saved = res !== false && saved;
        }
      } else {
        const list = rows.length === this.have.stems.length ? "" : ` ${rows.map((r) => tr(stemLabel(r.name))).join("+")}`;
        const res = await write(rows, `${safe} (${`${list}${tag}`.trim() || tr("stems")}).wav`);
        if (res === null || token !== this.token) return;
        saved = res !== false;
      }
      diagNote(`stem export done in ${Math.round((performance.now() - began) / 1000)} s`);
      this._progress("stExProgress", 100); haptic("success");
      this._note(saved ? `${tr(isNative() ? "Export complete" : "Export complete. The file was saved to Downloads.")} · ${took(performance.now() - began)}` : tr("Not saved"));
    } catch (err) {
      if (token !== this.token) return;
      haptic("error"); this._note(tr("Export failed")); console.warn("[stems]", err);
    } finally {
      if (token === this.token) { this.exporting = false; this.el.classList.remove("busy"); }
    }
  }
}
