// sound-panel.js — sound effects: EQ (simple / ten bands, presets), compressor, formant slider, balance.
// Other pieces are reached as this.xxx (see part.js).
import { BarSlider, EqBands } from "../widgets/slider.js";
import { haptic } from "../platform/haptics.js";
import { trimNum, signed } from "./number-menu.js";
import { $ } from "./dom.js";
import { compConfig, COMP_PRESETS, COMP_LIMITS, FORMANT_RANGE, EQ_FREQS, EQ_FULL_FREQS, eqSpec, expandEq, EQ_RANGE, EQ_PRESETS } from "../core.js";
import { Part } from "./part.js";

// The compressor page. Simple mode: light / medium / heavy (tuned presets that never startle, whichever is picked); detailed mode: five numbers to turn, each clamped to a safe range,
// makeup gain at most +12 dB, with a warning on the page; a limiter follows as a safety net (peaks never exceed full scale).
const COMP_NAMES = { light: "Light", medium: "Medium", heavy: "Heavy", custom: "Custom" };

export class SoundPanel extends Part {
  compSliders = {};
  boot() {
    // formant: a thick slider on the left (shift in semitones), a switch on the right (#formantOn). 0 is a detent (a rigid buzz), with a light one at every whole semitone (the slider buzzes itself, see slider.js)
    this.formantSlider = new BarSlider($("formant"), {
      min: -FORMANT_RANGE, max: FORMANT_RANGE, step: 0.5, tick: 1, value: this.settings.formant, def: 0, origin: 0, label: "Formant", format: (v) => signed(v, "st"),
      oninput: (v) => {
        this.settings.formant = v; this.playback.applyParams();
      },
      onchange: this.shell.saveSettings,
      onhold: () => this.tempo.openKnobMenu("formant"),                  // hold: type an exact number (the same small menu as the two knobs)
    });
    // balance: the bar reads L · C · R, and the sound leans towards wherever the line is; the centre is unchanged, turning towards one side lowers the other
    this.balanceSlider = new BarSlider($("balance"), {
      min: -1, max: 1, step: 0.05, value: this.settings.balance, def: 0, origin: 0, ariaLabel: "Balance", marks: ["L", "C", "R"],
      format: (v) => (v === 0 ? "C" : `${Math.round(Math.abs(v) * 100)}% ${v < 0 ? "left" : "right"}`),
      oninput: (v) => { this.settings.balance = v; this.player.setBalance(v); this.renderBalance(); },
      onchange: this.shell.saveSettings,
      onhold: () => this.askBalance(),                                   // hold: type an exact number
    });
    $("balanceVal").onclick = () => this.askBalance();
    this.renderBalance();
    this.eqBands = new EqBands($("eqBands"), { freqs: EQ_FREQS, range: EQ_RANGE, gains: this.settings.eq, oninput: this.eqInput("eq"), onchange: this.shell.saveSettings });
    this.eqBandsFull = new EqBands($("eqBandsFull"), { freqs: EQ_FULL_FREQS, range: EQ_RANGE, gains: this.settings.eqFull, oninput: this.eqInput("eqFull"), onchange: this.shell.saveSettings });
    {
      const host = $("eqPresets");
      for (const p of EQ_PRESETS) {
        const b = document.createElement("button");
        b.className = "chip"; b.textContent = p.name; b.dataset.id = p.id;
        b.onclick = () => {
          haptic("selection");
          this.setEqGains(this.presetGains(p)); this.settings.eqOn = true;
          this.shell.saveSettings(); this.pushEq(); this.panel.renderSettings();
        };
        host.appendChild(b);
      }
    }
    $("eqReset").onclick = () => {
      haptic("light");
      this.setEqGains(eqSpec(this.settings).freqs.map(() => 0));
      this.shell.saveSettings(); this.pushEq(); this.panel.renderSettings();
    };
    for (const b of $("eqMode").children) b.onclick = () => { if (this.settings.eqMode === b.dataset.v) return; this.settings.eqMode = b.dataset.v; haptic("selection"); this.shell.saveSettings(); this.pushEq(); this.panel.renderSettings(); };
    // each bar's default (double tap / Home) is the "medium" preset's value, the same one "Reset" goes back to
    for (const [key, label, step, fmt] of [
      ["compThreshold", "Threshold", 1, (v) => `${v} dB`], ["compRatio", "Ratio", 0.5, (v) => `${trimNum(v, 1)} : 1`],
      ["compAttack", "Attack", 1, (v) => `${v} ms`], ["compRelease", "Release", 10, (v) => `${v} ms`], ["compMakeup", "Makeup Gain", 0.5, (v) => `+${trimNum(v, 1)} dB`]]) {
      const [min, max] = COMP_LIMITS[key];
      this.compSliders[key] = new BarSlider($(key), { min, max, step, value: this.settings[key], def: COMP_PRESETS.medium[key], label, format: fmt,
        oninput: (v) => { this.settings[key] = v; if (this.settings.comp === "custom") this.applyComp(); },
        onchange: this.shell.saveSettings });
    }
    for (const b of $("compPresets").children) b.onclick = () => {
      haptic("selection");
      const mode = b.dataset.v;
      // entering detailed mode: start from the values of the preset just used (not from wherever it was last fiddled with)
      if (mode === "custom" && this.settings.comp !== "custom" && COMP_PRESETS[this.settings.comp]) Object.assign(this.settings, COMP_PRESETS[this.settings.comp]);
      this.settings.comp = mode; this.settings.compOn = true;
      this.shell.saveSettings(); this.applyComp(); this.panel.renderSettings();
      if (mode === "custom") requestAnimationFrame(() => { const el = $("compDetail"); el.scrollIntoView({ block: "nearest", behavior: "smooth" }); });
    };
    $("compReset").onclick = () => { haptic("light"); Object.assign(this.settings, COMP_PRESETS.medium); this.shell.saveSettings(); this.applyComp(); this.renderComp(); };
    this.applyComp();
  }
  // EQ: vertical sliders + a few presets; normally one row, expanding when tapped. Two modes: simple (5 bands) and detailed (10 bands, one per octave), each with its own row of sliders and its own gains
  /** hand the current set (mode, gains, switch) to the player */
  pushEq() { const e = eqSpec(this.settings); this.player.setEq({ on: this.settings.eqOn, gains: e.gains, freqs: e.freqs, q: e.q }); }
  eqInput(key) { return (gains) => {
    this.settings[key] = gains;
    if (!this.settings.eqOn) { this.settings.eqOn = true; this.panel.renderToggles(); }       // moving a slider counts as turning it on (the switches in settings follow)
    this.pushEq(); this.renderEq();
  }; }
  /** what numbers a preset means in the current mode (detailed mode: 5-band presets interpolated by frequency to 10 bands) */
  presetGains(p) { return this.settings.eqMode === "full" ? expandEq(p.gains) : p.gains; }
  presetOf(gains) { return EQ_PRESETS.find((p) => this.presetGains(p).every((g, i) => g === gains[i])) || null; }
  setEqGains(gains) { if (this.settings.eqMode === "full") { this.settings.eqFull = [...gains]; this.eqBandsFull.set(this.settings.eqFull); } else { this.settings.eq = [...gains]; this.eqBands.set(this.settings.eq); } }
  renderEq() {
    const full = this.settings.eqMode === "full", gains = eqSpec(this.settings).gains, p = this.presetOf(gains);
    for (const b of $("eqMode").children) b.setAttribute("aria-checked", String(b.dataset.v === this.settings.eqMode));
    $("eqBands").hidden = full; $("eqBandsFull").hidden = !full;
    $("eqBandsFull").classList.toggle("off", !this.settings.eqOn);
    $("eqName").textContent = !this.settings.eqOn ? "Off" : p ? p.name : "Custom";
    for (const b of $("eqPresets").children) b.setAttribute("aria-pressed", String(!!p && b.dataset.id === p.id));
    $("eqBands").classList.toggle("off", !this.settings.eqOn);
    $("eqReset").disabled = gains.every((g) => g === 0);
  }
  applyComp() { return this.player.setComp(compConfig(this.settings)); }
  renderComp() {
    $("compName").textContent = this.settings.compOn ? COMP_NAMES[this.settings.comp] : "Off";
    for (const b of $("compPresets").children) b.setAttribute("aria-pressed", String(b.dataset.v === this.settings.comp));
    $("compDetail").hidden = this.settings.comp !== "custom";
    $("compPresets").classList.toggle("off", !this.settings.compOn);
    for (const k of Object.keys(this.compSliders)) this.compSliders[k].set(this.settings[k], false);
  }
  /** a typed formant value (not rounded to steps), applied just like dragging the slider */
  setFormant(v) { this.formantSlider.set(v, true, false); }
  /** the value right of the title: centre / 30% left / 30% right */
  renderBalance() { const v = this.settings.balance, el = $("balanceVal"), text = Math.round(Math.abs(v) * 100) === 0 ? "C" : `${Math.round(Math.abs(v) * 100)}% ${v < 0 ? "left" : "right"}`; if (el.textContent !== text) el.textContent = text; }
  /** type the balance directly: −100 (left channel only) … 0 (unchanged) … 100 (right channel only), down to 1 (one slider step is 5) */
  askBalance() {
    this.tempo.askNumber({ title: "Balance (−100 = left, 100 = right)", unit: "%", min: -100, max: 100, step: 5, def: 0, anchor: $("balance"),
      get: () => Math.round(this.settings.balance * 100),
      set: (v) => { this.balanceSlider.set(Math.max(-1, Math.min(1, Math.round(v) / 100)), true, false); this.shell.saveSettings(); } });
  }
  /** set the formant and balance sliders from the settings (after opening the settings panel or changing language) */
  renderSliders() {
    this.formantSlider.set(this.settings.formant, false, false);      // not rounded: may be a typed number (1.3)
    this.formantSlider.disabled = !this.settings.formantOn;
    this.balanceSlider.set(this.settings.balance, false, false);      // not rounded: may be a typed number (0.37)
    this.renderBalance();
  }
}

SoundPanel.uses = ["panel","playback","shell","tempo"];
SoundPanel.shares = ["player","settings"];
