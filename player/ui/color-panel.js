// color-panel.js — for debugging: the flowing wave's tuning panel, only shown with ?colors=1 in the URL, for choosing colours and motion by eye.
//
// Light mode: one colour for each of the four dispersion copies + the overlapping core; dark mode: the four dispersion copies (the core is the white the copies add up to, not set separately).
// Each colour has three sliders (R / G / B, 0–255) plus a system colour picker, taking effect immediately (the wave uses the new colour on the next frame).
// Changed values are stored in this browser (localStorage) and survive a refresh; "Copy values" copies the whole set as text that can be pasted into glow.js.
// Light / dark follows the Appearance setting: to see the other mode, switch it in settings.
// Motion: five parameters; time: attack / release of the impacts and of the overall following (ms, sliders on a log scale). All in MOTION in glow.js,
// likewise applied immediately, stored, and copied together.
import { LIGHT_PALETTES, DARK_PALETTE, MOTION } from "../widgets/glow.js";
import { DARK } from "../platform/theme.js";

const KEY = "prostretch.glowColors";
const clone = (x) => JSON.parse(JSON.stringify(x));
const DEFAULTS = { light: clone(LIGHT_PALETTES.tuned), dark: clone(DARK_PALETTE), motion: { ...MOTION } };
/** motion sliders: [key, name, min, max, step, description]; a step of "ms" means a time: stored in seconds, shown in ms, slider on a log scale (fine at the short end too) */
const MOTION_KNOBS = [
  ["gain", "Overall Amount", 0.3, 2, 0.05, "Scales all motion together"],
  ["expand", "Contrast", 1, 3, 0.1, "Higher makes quiet passages smaller and climaxes larger"],
  ["punch", "Hit Impact", 0, 2.5, 0.05, "How hard the wave jumps on drum hits and piano notes"],
  ["onsetDb", "Onset Threshold dB", 1, 8, 0.5, "Lower is more sensitive (small sounds also make it jump)"],
  ["spread", "Dispersion Offset", 0.3, 1.6, 0.05, "How far the colors are offset from each other"],
];
const TIME_KNOBS = [
  ["attack", "Impact Attack ms · Electronic", 0.002, 0.3, "ms", "How fast an impact peaks in energetic songs (electronic, DnB)"],
  ["release", "Impact Release ms · Electronic", 0.03, 2, "ms", "How long an impact takes to fall back"],
  ["attackCalm", "Impact Attack ms · Classical", 0.002, 0.5, "ms", "Calm songs (classical, piano); other songs fall between the two by their energy value"],
  ["releaseCalm", "Impact Release ms · Classical", 0.03, 3, "ms", "How long an impact takes to fall back"],
  ["followAttack", "Follow Attack ms", 0.005, 1, "ms", "How fast the base wave height rises with loudness"],
  ["followRelease", "Follow Release ms", 0.05, 4, "ms", "How long the wave height takes to fall after the sound gets quieter"],
];
/** fill in missing motion parameters with the defaults */
const fixMotion = (m) => ({ ...MOTION, ...(m || {}) });
const toHex = (c) => "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
const fromHex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

function load() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "null");
    if (v && v.light && v.light.pal && v.light.pal.length === 4 && v.light.core && v.dark && v.dark.pal && v.dark.pal.length === 4) return { ...v, motion: fixMotion(v.motion) };
  } catch { /* unreadable: use the defaults */ }
  return clone(DEFAULTS);
}
function save(state) { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* cannot be stored: just not kept after a refresh */ } }

const CSS = `
.cp { position: fixed; z-index: 99999; top: calc(env(safe-area-inset-top, 0px) + 10px); right: 10px; width: 272px; max-height: calc(100vh - 20px); overflow: auto;
  border-radius: 16px; padding: 10px 12px 12px; font: 13px/1.35 -apple-system, BlinkMacSystemFont, "Helvetica Neue", "PingFang SC", sans-serif;
  background: #fff; color: #1c1c1e; box-shadow: 0 8px 30px rgba(0, 0, 0, .18), 0 0 0 .5px rgba(0, 0, 0, .12); -webkit-user-select: none; user-select: none; }
.cp.min > :not(.cp-head) { display: none; }
.cp-head { display: flex; align-items: center; gap: 8px; font-weight: 600; }
.cp-head span { flex: 1; }
.cp-mode { font-weight: 400; color: #6e6e73; font-size: 12px; margin: 2px 0 6px; }
.cp h4 { margin: 12px 0 4px; font-size: 12px; font-weight: 600; color: #6e6e73; }
.cp h4.on { color: #0a84ff; }
.cp-row { display: grid; grid-template-columns: 34px 30px 1fr; align-items: center; gap: 4px 8px; padding: 6px 0; border-top: .5px solid rgba(60, 60, 67, .18); }
.cp-row > label { font-weight: 600; }
.cp-row input[type=color] { width: 30px; height: 30px; padding: 0; border: 0; border-radius: 8px; background: none; cursor: pointer; }
.cp-hex { font: 12px ui-monospace, Menlo, monospace; color: #6e6e73; }
.cp-sl { grid-column: 1 / -1; display: grid; grid-template-columns: 14px 1fr 30px; align-items: center; gap: 6px; font: 11px ui-monospace, Menlo, monospace; }
.cp-sl input { width: 100%; margin: 0; height: 24px; }
/* the track shows how the colour changes as this one channel goes from 0 to 255 (like a colour picker), not the page sliders' blue progress fill */
.cp-sl input::-webkit-slider-runnable-track { height: 10px; border-radius: 5px; background: var(--cp-grad); box-shadow: inset 0 0 0 .5px rgba(0, 0, 0, .15); }
.cp-sl input::-moz-range-track { height: 10px; border-radius: 5px; background: var(--cp-grad); }
.cp-sl input::-moz-range-progress { background: transparent; }
.cp-sl input::-webkit-slider-thumb { width: 18px; height: 18px; margin-top: -4px; }
.cp-sl input::-moz-range-thumb { width: 18px; height: 18px; }
.cp-sl output { text-align: right; }
.cp-btns { display: flex; gap: 6px; margin-top: 12px; flex-wrap: wrap; }
.cp button { font: inherit; border: 0; border-radius: 9px; padding: 6px 10px; background: rgba(120, 120, 128, .16); color: inherit; cursor: pointer; }
.cp button.primary { background: #0a84ff; color: #fff; }
.cp-note { font-size: 11px; color: #6e6e73; margin-top: 8px; }
.cp-m { grid-template-columns: 1fr; gap: 2px; }
.cp-m .cp-sl { grid-template-columns: 1fr 36px; }
.cp-m small { font-size: 11px; color: #8e8e93; }
:root[data-theme="dark"] .cp { background: #1c1c1e; color: #f2f2f7; box-shadow: 0 8px 30px rgba(0, 0, 0, .5), 0 0 0 .5px rgba(255, 255, 255, .14); }
:root[data-theme="dark"] .cp-mode, :root[data-theme="dark"] .cp h4, :root[data-theme="dark"] .cp-hex, :root[data-theme="dark"] .cp-note { color: #98989f; }
:root[data-theme="dark"] .cp-row { border-top-color: rgba(84, 84, 88, .5); }`;

/** attach the panel. glow = the GlowWave in spectrum.js */
export function mountColorPanel(glow) {
  const state = load();
  const apply = () => { glow.setLightPalette(state.light); glow.setDarkPalette(state.dark); glow.setMotion(state.motion); save(state); };
  apply();

  const style = document.createElement("style"); style.textContent = CSS; document.head.appendChild(style);
  const el = document.createElement("div"); el.className = "cp"; el.setAttribute("role", "dialog"); el.setAttribute("aria-label", "Wave Tuning (Debug)");
  el.innerHTML = `<div class="cp-head"><span>Wave Tuning (Debug)</span><button type="button" data-act="min">Close</button></div>
    <div class="cp-mode"></div><div class="cp-body"></div>
    <div class="cp-btns"><button type="button" class="primary" data-act="copy">Copy Values</button><button type="button" data-act="reset">Reset</button></div>
    <div class="cp-note">Changes take effect immediately and are stored in this browser. Switch between light and dark under Theme in settings; the wave is easiest to judge while a song plays (paused, it is a thin line).</div>`;
  document.body.appendChild(el);
  const body = el.querySelector(".cp-body"), modeEl = el.querySelector(".cp-mode");
  const dark = DARK;
  const showMode = () => {
    modeEl.textContent = dark.matches ? "Dark mode is on: changes to the dark set show immediately" : "Light mode is on: changes to the light set show immediately";
    el.querySelectorAll("h4").forEach((h) => h.classList.toggle("on", (h.dataset.mode === "light" || h.dataset.mode === "dark") && (h.dataset.mode === "dark") === dark.matches));
  };
  dark.addEventListener?.("change", showMode);

  /** one colour: colour picker + hex + three R / G / B sliders; get / set read and write that [r, g, b] in state */
  const row = (label, get, set) => {
    const r = document.createElement("div"); r.className = "cp-row";
    r.innerHTML = `<label>${label}</label><input type="color" aria-label="${label}"><span class="cp-hex"></span>` +
      ["R", "G", "B"].map((ch) => `<div class="cp-sl"><span>${ch}</span><input type="range" min="0" max="255" step="1" aria-label="${label} ${ch}"><output></output></div>`).join("");
    const pick = r.querySelector("input[type=color]"), hex = r.querySelector(".cp-hex"), sliders = [...r.querySelectorAll("input[type=range]")], outs = [...r.querySelectorAll("output")];
    const show = () => {
      const c = get(); pick.value = toHex(c); hex.textContent = toHex(c);
      sliders.forEach((s, i) => {
        s.value = c[i]; outs[i].textContent = c[i];
        const lo = c.slice(), hi = c.slice(); lo[i] = 0; hi[i] = 255;
        s.style.setProperty("--cp-grad", `linear-gradient(90deg, ${toHex(lo)}, ${toHex(hi)})`);
      });
    };
    pick.addEventListener("input", () => { set(fromHex(pick.value)); apply(); show(); });
    sliders.forEach((s, i) => s.addEventListener("input", () => { const c = get().slice(); c[i] = +s.value; set(c); apply(); show(); }));
    show();
    return { el: r, show };
  };
  let rows = [];
  const build = () => {
    body.textContent = ""; rows = [];
    const section = (title, mode) => { const h = document.createElement("h4"); h.textContent = title; h.dataset.mode = mode; body.appendChild(h); };
    section("Light Mode", "light");
    state.light.pal.forEach((_, i) => { const x = row(`Color ${i + 1}`, () => state.light.pal[i], (c) => { state.light.pal[i] = c; }); rows.push(x); body.appendChild(x.el); });
    { const x = row("Core", () => state.light.core, (c) => { state.light.core = c; }); rows.push(x); body.appendChild(x.el); }
    section("Dark Mode", "dark");
    state.dark.pal.forEach((_, i) => { const x = row(`Color ${i + 1}`, () => state.dark.pal[i], (c) => { state.dark.pal[i] = c; }); rows.push(x); body.appendChild(x.el); });
    const knob = ([key, label, min, max, step, note]) => {
      const ms = step === "ms", lo = Math.log(min), hi = Math.log(max);
      const r = document.createElement("div"); r.className = "cp-row cp-m";
      r.innerHTML = `<label>${label}</label><div class="cp-sl"><input type="range" min="${ms ? 0 : min}" max="${ms ? 1 : max}" step="${ms ? 0.001 : step}" aria-label="${label}"><output></output></div><small>${note}</small>`;
      const sl = r.querySelector("input"), out = r.querySelector("output");
      const show = () => {
        const v = state.motion[key];
        const p = ms ? (Math.log(Math.max(min, Math.min(max, v))) - lo) / (hi - lo) : (v - min) / (max - min);
        sl.value = ms ? p : v;
        out.textContent = ms ? (v < 0.01 ? (v * 1000).toFixed(1) : Math.round(v * 1000)) : (+v).toFixed(step < 0.1 ? 2 : 1);
        sl.setAttribute("aria-valuetext", ms ? `${out.textContent} ms` : out.textContent);
        sl.style.setProperty("--cp-grad", `linear-gradient(90deg, #0a84ff ${p * 100}%, rgba(120,120,128,.25) ${p * 100}%)`);
      };
      sl.addEventListener("input", () => {
        // time: log scale back to seconds, kept to 0.1 ms
        state.motion[key] = ms ? Math.round(Math.exp(lo + +sl.value * (hi - lo)) * 1e4) / 1e4 : +sl.value;
        apply(); show();
      });
      show(); body.appendChild(r);
    };
    section("Motion", "motion");
    MOTION_KNOBS.forEach(knob);
    section("Time (Attack / Release)", "time");
    TIME_KNOBS.forEach(knob);
    showMode();
  };
  build();

  el.addEventListener("click", async (e) => {
    const act = e.target.closest("button")?.dataset.act;
    if (act === "min") { el.classList.toggle("min"); e.target.textContent = el.classList.contains("min") ? "Expand" : "Close"; }
    else if (act === "reset") { const d = clone(DEFAULTS); state.light = d.light; state.dark = d.dark; state.motion = d.motion; apply(); build(); }
    else if (act === "copy") {
      const text = JSON.stringify({ light: { pal: state.light.pal.map(toHex), core: toHex(state.light.core) }, dark: { pal: state.dark.pal.map(toHex) }, motion: state.motion });
      let ok = false;
      try { await navigator.clipboard.writeText(text); ok = true; } catch {
        const t = document.createElement("textarea"); t.value = text; document.body.appendChild(t); t.select();
        try { ok = document.execCommand("copy"); } catch { /* cannot copy: the text is shown below instead */ }
        t.remove();
      }
      e.target.textContent = ok ? "Copied" : "Copy Failed";
      if (!ok) window.prompt("Copy this:", text);
      setTimeout(() => { e.target.textContent = "Copy Values"; }, 1500);
    }
  });
  return el;
}
