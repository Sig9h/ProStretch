// tempo-controls.js — tempo and pitch: BPM sync, the two knobs, the big numbers in the top bar, holding a knob to type a number.
// Other classes are reached as this.xxx (see part.js); start-up work goes in boot…, called in order by app.js.
import { Knob } from "../widgets/knob.js";
import { haptic, valueHaptic } from "../platform/haptics.js";
import { TuneMeter, flipText } from "../widgets/tune-meter.js";
import { NumberMenu, trimNum } from "./number-menu.js";
import { $, holdRepeat } from "./dom.js";
import { speedFloor, SPEED_MAX, knobToSpeed, speedToKnob, FORMANT_RANGE, BPM_MIN, BPM_MAX } from "../core.js";
import { Part } from "./part.js";
import { PRIORITY_AHEAD } from "./app-const.js";

export class TempoControls extends Part {
  #speedKnob;
  #pitchKnob;
  // while a knob is turned, the title in the top bar is replaced by big numbers: 1.12x, +12 st (the finger covers the knob's own text); back to the title a moment after release
  bigTimer = 0;
  knobBusy = false;

  // readable but not writable by other pieces (changes only through this class's methods)
  get speedKnob() { return this.#speedKnob; }
  get pitchKnob() { return this.#pitchKnob; }
  boot() {
    this.syncEl = $("sync");
    this.bpmEl = $("bpm");
    this.syncEl.onchange = async () => {
      this.settings.sync = this.syncEl.checked;
      haptic("light");
      this.shell.saveSettings(); this.renderSync(); this.trackList.rerenderBpmCells();
      if (this.settings.sync && this.loader.current && this.loader.current.status !== "done" && this.loader.current.status !== "failed") {
        this.nowBar.setStatus("Measuring BPM…");
        await this.lib.ensureAnalyzed(this.loader.current);
        this.nowBar.setStatus("");
      }
      this.playback.applyParams();
      if (this.settings.sync) this.lib.prioritize(this.queue.upcoming(PRIORITY_AHEAD));
    };
    // − / +: one BPM per click, hold for continuous adjustment
    holdRepeat($("bpmDown"), () => this.stepTarget(-1), 400, 80);
    holdRepeat($("bpmUp"), () => this.stepTarget(1), 400, 80);
    this.bpmEl.onchange = () => { haptic("light"); this.setTarget(parseFloat(this.bpmEl.value)); };
    this.bpmEl.onkeydown = (e) => { if (e.key === "Enter") this.bpmEl.blur(); };
    // the indicator next to the big numbers (tempo: flowing light; pitch: a bow-tie shape), see tune-meter.js
    this.tuneMeter = new TuneMeter($("nbMeter"));
    this.#speedKnob = new Knob($("speedKnob"), {
      value: this.settings.speed, def: 1, label: "Speed", step: 0.01, tick: 0.05,
      map: (p) => knobToSpeed(p, speedFloor(this.settings)), unmap: (v) => speedToKnob(v, speedFloor(this.settings)),
      format: this.fmtSpeed,
      onchange: (v) => { this.settings.speed = v; this.shell.saveSettings(); this.playback.applyParams(); this.showBig(this.bigSpeed(v), "speed", v); },
      ondrag: (on) => { this.knobDrag(on); if (on) this.showBig(this.bigSpeed(this.settings.speed), "speed", this.settings.speed); },
      onhold: () => this.openKnobMenu("speed"), ontap: () => this.tapKnob("speed"), ondouble: () => this.closeKnobMenu(),
    });
    this.#pitchKnob = new Knob($("pitchKnob"), {
      value: this.settings.pitch, def: 0, label: "Pitch", suffix: "st", unit: " semitones", step: this.settings.pitchStep, tick: 1,
      map: (p) => p * this.settings.pitchRange, unmap: (v) => v / this.settings.pitchRange, format: this.pitchFormat,          // the limits are in settings: ±12 or ±24
      onchange: (v) => { this.settings.pitch = v; this.shell.saveSettings(); this.playback.applyParams(); this.fitPitchKnob(); this.showBig(this.bigPitch(v), "pitch", v); },
      ondrag: (on) => { this.knobDrag(on); if (on) this.showBig(this.bigPitch(this.settings.pitch), "pitch", this.settings.pitch); },
      onhold: () => this.openKnobMenu("pitch"), ontap: () => this.tapKnob("pitch"), ondouble: () => this.closeKnobMenu(),
    });
    this.#pitchKnob.set(this.settings.pitch, false, false);            // a number typed by hand last time (not on a step) is kept as is
    $("miniPitch").querySelector(".mini-val").innerHTML = "<small data-i18n-skip>st</small>";
    this.miniCtl($("miniSpeed"), this.#speedKnob, "");
    this.miniCtl($("miniPitch"), this.#pitchKnob, " semitones");
    this.fitPitchKnob();
    // the menu itself is NumberMenu in number-menu.js; registered users and a few thin wrappers live here
    // Registered users of the small "type an exact number" menu: the tempo knob, the pitch knob, and the formant slider (popped up by holding it). Each: title, unit, range, current value, how to set it, step size for − / +, default.
    // The balance slider and the sliders in the separation panel borrow it through askNumber
    this.KM = {
      speed: { title: () => `Speed (${speedFloor(this.settings)}–${SPEED_MAX}×)`, unit: "×", min: () => speedFloor(this.settings), max: () => SPEED_MAX, get: () => this.settings.speed, set: (v) => this.#speedKnob.set(v, true, false), step: () => 0.01, def: 1 },
      pitch: { title: () => `Pitch (±${this.settings.pitchRange} semitones)`, unit: "st", min: () => -this.settings.pitchRange, max: () => this.settings.pitchRange, get: () => this.settings.pitch, set: (v) => this.#pitchKnob.set(v, true, false), step: () => this.settings.pitchStep || 1, def: 0 },
      // the formant is in the settings panel: the panel stays when this menu pops up (the other two pop up from knobs, and the panel closes)
      formant: { title: () => `Formant (±${FORMANT_RANGE} semitones)`, unit: "st", min: () => -FORMANT_RANGE, max: () => FORMANT_RANGE, get: () => this.settings.formant, set: (v) => this.sound.setFormant(v), step: () => 0.5, def: 0, keepQuick: true },
    };
    this.numberMenu = new NumberMenu({
      el: $("knobMenu"), kinds: this.KM,
      // where the menu grows out of: normally the knob; the thin slider when the mini version is showing; for the formant, its slider
      anchorOf: (kind) => (kind === "formant" ? $("formant") : $(this.miniOn() ? (kind === "speed" ? "miniSpeed" : "miniPitch") : kind === "speed" ? "speedKnob" : "pitchKnob")),
      ownerKind: (el) => (el.closest(".knob-dial, .mini-ctl") ? (el.closest("#speedKnob, #miniSpeed") ? "speed" : "pitch") : null),
      beforeOpen: (K) => { if (!K.keepQuick && this.panel.quickIsOpen()) this.panel.closeQuick(); this.trackList.closeSortMenu(); this.rowMenu.closeRowMenu(); },
      haptic,
    });
  }
  renderSync() {
    this.syncEl.checked = this.settings.sync;
    $("syncBox").classList.toggle("on", this.settings.sync);
    if (document.activeElement !== this.bpmEl) this.bpmEl.value = this.nowBar.fmt1(this.settings.targetBpm);
  }
  setTarget(v) {
    if (!Number.isFinite(v)) { this.renderSync(); return; }
    this.settings.targetBpm = Math.min(BPM_MAX, Math.max(BPM_MIN, Math.round(v * 10) / 10));
    this.shell.saveSettings(); this.renderSync(); this.trackList.rerenderBpmCells(); this.playback.applyParams();
  }
  /** plus / minus one (buttons, hold for continuous adjustment): a "selection" haptic per change, a rigid one at the end */
  stepTarget(d) { const before = this.settings.targetBpm; this.setTarget(Math.round(before) + d); valueHaptic(before, this.settings.targetBpm, { tick: 1, min: BPM_MIN, max: BPM_MAX }); }
  fmtSpeed(v) { return `×${v.toFixed(2)}`; }
  showBig(text, kind = null, value = 0) {
    const tm = $("time"), now = document.querySelector(".now");
    if (!now.classList.contains("tuning")) { const r = tm && tm.offsetWidth ? tm.getBoundingClientRect().right - now.getBoundingClientRect().right : 0; $("nowBig").style.setProperty("--nb-right", `${-Math.max(0, r)}px`); }
    flipText($("nbNum"), text);
    if (kind) { $("nowBig").dataset.kind = kind; this.tuneMeter.set(kind, value, this.settings.pitchRange); this.tuneMeter.start(); }
    document.querySelector(".now").classList.add("tuning");
    clearTimeout(this.bigTimer);
    if (!this.knobBusy) this.bigTimer = setTimeout(this.hideBig, 900);
  }
  hideBig() { document.querySelector(".now").classList.remove("tuning"); setTimeout(() => { if (!document.querySelector(".now.tuning")) this.tuneMeter.stop(); }, 200); }
  knobDrag(on) { this.knobBusy = on; clearTimeout(this.bigTimer); if (!on) this.bigTimer = setTimeout(this.hideBig, 650); }
  // The big numbers in the top bar: fixed length, only the digits change: "␣+5.5 st", "−11.0 st", "0.70x". Every character sits in a fixed-width cell (flipText + CSS),
  // so different fonts and the different widths of "+" and "−" never shift the string. The pitch sign sits right next to the digits: with one digit it takes the tens cell, with a blank in front
  // (␣ = U+2007, as wide as a digit), keeping the decimal point and units aligned with two-digit values
  bigSpeed(v) { return `${v.toFixed(2)}x`; }
  bigPitch(v) {
    const d = this.settings.pitchStep < 0.1 ? 2 : 1, a = Math.abs(v) < 0.005 ? 0 : Math.abs(v), [i, f] = a.toFixed(d).split(".");
    return `${i.length < 2 ? "\u2007" : ""}${a === 0 ? "±" : v > 0 ? "+" : "−"}${i}.${f} st`;
  }
  // the number on the knob: integers without decimals, otherwise at most two places (+12.5, +0.25)
  pitchFormat(v) { return Math.abs(v) < 0.005 ? "0" : `${v > 0 ? "+" : "−"}${trimNum(Math.abs(v))}`; }
  // the mini version (with the detail view open, and always on small phones; see .mini in index.html): another look for the same knob
  miniOn() { const c = document.documentElement.classList; return (this.detailView.detailOpen() || c.contains("small-phone")) && !c.contains("side-dock"); }      // small phones always use the strip; with the knobs on the side (foldables) they do not shrink to it
  miniCtl(el, knob, unit) {
    const val = el.querySelector(".mini-val");
    knob.attach(el, (v, p) => {
      const text = knob.format(v);
      if (val.firstChild && val.firstChild.nodeType === 3) val.firstChild.nodeValue = text; else val.prepend(text);
      const f = (p + 1) / 2;      // 0..1; the fill runs edge to edge, the thin line from 14px off one edge to 14px off the other, so it always sits inside the fill (see .mini-pos in dock.css)
      el.style.setProperty("--f", f.toFixed(4)); el.style.setProperty("--fa", Math.min(0.5, f).toFixed(4)); el.style.setProperty("--fw", Math.abs(f - 0.5).toFixed(4));
      el.setAttribute("aria-valuenow", String(v)); el.setAttribute("aria-valuemin", String(knob.map(-1))); el.setAttribute("aria-valuemax", String(knob.map(1)));
      el.setAttribute("aria-valuetext", text + unit);
    });
  }
  /** values with decimals (+12.5st) use smaller text to fit inside the dial */
  fitPitchKnob() { $("pitchKnob").classList.toggle("tight", Math.abs(this.settings.pitch - Math.round(this.settings.pitch)) > 0.005); }
  /** whether the "type an exact number" menu is open (whoever opened it) */
  knobMenuOpen() { return this.numberMenu.isOpen; }
  openKnobMenu(kind, feel = "medium") { this.numberMenu.open(kind, feel); }
  closeKnobMenu() { this.numberMenu.close(); }
  tapKnob(kind) { this.numberMenu.tap(kind); }
  /** sliders elsewhere (the balance slider, the ones in the separation panel) held to type a number: borrow this menu. spec = { title, unit, min, max, step, def, get, set, anchor } */
  askNumber(spec) { this.numberMenu.ask(spec); }
  /** BPM sync on / off (S on the keyboard) */
  toggleSync() { this.syncEl.checked = !this.syncEl.checked; this.syncEl.onchange(); }
  /** semitones per step of the pitch knob (changed in settings) */
  setPitchStep(step) { this.#pitchKnob.step = step; }
  /** set tempo / pitch (like turning the knob: save settings, send to the engine, show big numbers in the top bar). The remaining arguments pass straight to the knob (notify, snap) */
  setSpeed(v, ...rest) { this.#speedKnob.set(v, ...rest); }
  setPitch(v, ...rest) { this.#pitchKnob.set(v, ...rest); }
  /** rewrite the text on the tempo knob (the displayed multiplier changes when the sync switch or target BPM changes) */
  refreshSpeedText() { this.#speedKnob.setFormat(this.fmtSpeed); }
}

TempoControls.uses = ["detailView","loader","nowBar","panel","playback","queue","rowMenu","shell","sound","trackList"];
TempoControls.shares = ["lib","settings"];
