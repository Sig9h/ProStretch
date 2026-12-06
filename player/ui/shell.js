// shell.js — the outer shell: reading and writing settings, safe areas and screen corner radius, following the system text size, interface language, liquid glass.
// Other classes are reached as this.xxx (see part.js); start-up work goes in boot…, called in order by app.js.
import { glassify, IS_WEBKIT } from "../widgets/glass.js";
import { startI18n, setLanguage } from "../platform/i18n.js";
import { nativeSafeArea, platform } from "../platform/native.js";
import { $ } from "./dom.js";
import { DEFAULT_SETTINGS, sanitizeSettings, sideStripOf, smallPhone } from "../core.js";
import { Part } from "./part.js";

const SETTINGS_KEY = "prostretch-settings";
// iPhone screen corner radius (pt): the web page cannot read it, so it is looked up by screen size; the bottom dock's radius = screen radius − margin (concentric). If not found, the estimate in the CSS is used
const IPHONE_SCREEN_R = { "375x812": 41, "414x896": 41, "390x844": 47.33, "428x926": 53.33, "393x852": 55, "430x932": 55,
  "402x874": 62, "440x956": 62, "420x912": 62 };

/** iPhone / iPad, in the app or in a browser (an iPad's browser may present itself as a Mac: told apart by its touch screen) */
const isIos = () => platform() === "ios" || /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

export class Shell extends Part {
  boot1() {
    {
      const key = `${Math.min(screen.width, screen.height)}x${Math.max(screen.width, screen.height)}`;
      const r = /iPhone/.test(navigator.userAgent) ? IPHONE_SCREEN_R[key] : null;
      if (r) document.documentElement.style.setProperty("--screen-r", `${r}px`);
      // small phones (iPhone SE class, see core.js): the knob row is the slim slider strip all the time, leaving more room for the list (see .small-phone in dock.css)
      document.documentElement.classList.toggle("small-phone", smallPhone(screen.width, screen.height));
    }
    // App: ask the native side again for the safe areas (iOS) and screen corner radius (see the note on --safe-t in styles/tokens.css); asked again on rotation and when returning to the foreground
    {
      const ask = async () => {
        const a = await nativeSafeArea();
        if (!a) return;
        const root = document.documentElement.style;
        for (const [k, v] of [["t", a.top], ["b", a.bottom], ["l", a.left], ["r", a.right]]) if (typeof v === "number") root.setProperty(`--native-${k}`, `${Math.max(0, v)}px`);      // Android gives no safe areas (env() is accurate there)
        // a strip at the side of the screen reserved by the system (foldables: time and signal arranged vertically in a strip on the right, so the right safe area is eighty-odd):
        // the knob row goes vertically into that strip (Apple's iPhone Duo design guidelines: on such screens controls like toolbars and tab bars sit at the side, below the status bar). See .side-dock in dock.css
        const side = sideStripOf(a);      // an ordinary iPhone in landscape (wide on both sides) does not count, see core.js
        document.documentElement.classList.toggle("side-dock", !!side); document.documentElement.classList.toggle("side-dock-l", side === "l");
        if (typeof a.radius === "number" && a.radius >= 0) root.setProperty("--screen-r", `${a.radius}px`);      // the screen corner radius measured by the system (iOS 26+): more accurate than the table above, also right for new models and iPad windows
        // the window controls of an iPad window (top-left corner): how far the top bar's content moves right, and how far below them things growing upwards stop (see .top and .quick)
        root.setProperty("--win-l", `${Math.max(0, a.cornerLeft || 0)}px`); root.setProperty("--win-t", `${Math.max(0, a.cornerTop || 0)}px`);
      };
      ask();
      window.addEventListener("resize", () => setTimeout(ask, 150));
      document.addEventListener("visibilitychange", () => { if (!document.hidden) ask(); });
    }
    document.documentElement.classList.toggle("webkit", IS_WEBKIT);     // a few rules in the style sheet are only for iOS / Safari
    this.app.settings = this.loadSettings();
    this.lib.setOptions({ halfBeat: this.settings.halfBeat, octave: this.settings.octaveFix });      // the analysis options (half-beat fix, double-tempo fix) follow the settings
    // interface language: text in the source is English; i18n.js watches the page and swaps in the chosen language (so the code below simply writes English)
    startI18n(this.settings.lang);
    this.applyTextScale();
    document.addEventListener("visibilitychange", () => { if (!document.hidden) this.applyTextScale(); });      // came back after changing the text size in system settings
    // The window lost focus (⌘Tab away, clicked another program, taking a screenshot): the browser does not know where the mouse went, and a hover highlight resting on a row or button stays lit.
    // Collapse it first (every hover effect in styles/responsive.css requires html without away), and restore it as soon as the mouse moves inside the page
    {
      const root = document.documentElement;
      let away = false;
      window.addEventListener("blur", () => { away = true; root.classList.add("away"); });
      const back = () => { if (away) { away = false; root.classList.remove("away"); } };
      window.addEventListener("pointermove", back, { passive: true });
      window.addEventListener("pointerdown", back, { passive: true });
    }
    window.addEventListener("resize", this.applyTextScale);
    // text size can also be dragged directly in Control Center (the app stays in front, so no event at all): on iOS check every 3 s and only change when it differs
    if (isIos()) setInterval(() => { if (!document.hidden) this.applyTextScale(); }, 3000);
  }
  boot2() {
    glassify($("nowBar"), "bar");
    glassify($("deck"), "toolbar");                     // player: the waveform progress bar and playback controls share this piece (they are not glass themselves)
    glassify(this.nowBar.wave.lensGlass, "loupe");
    glassify(document.querySelector(".bottom"), "toolbar");
    // The settings card: refracting glass like the other overlays. Its height animates when paging, and refracting glass has to re-lay out on every size change,
    // so the engine is frozen while paging (freezeGlass in goPage: laid out for the taller end, and again after the animation);
    // measured in Chromium on a computer, opening, paging and closing produce no frame over 25 ms. ?sheetglass=0 in the URL switches back to CSS glass for comparison.
    // only matters in Chromium: iPhone / iPad (WebKit) cannot draw refraction, so all glass there is CSS glass anyway (see glass.js)
    glassify($("quickSettings"), "popover", /[?&]sheetglass=0/.test(location.search) ? { refractionMode: "css" } : {});
    glassify($("knobMenu"), "popover");
    glassify($("langMenu"), "popover");
    glassify($("quickCard"), "popover");
    glassify(document.querySelector(".search"), "control");
    glassify($("sortBtn"), "control");
    glassify($("sortMenu"), "popover");
    glassify($("rowMenu"), "popover");
    glassify($("exportSheet"), "popover");
    // tapping the spectrum = play / pause
    $("spectrum").onclick = () => { if (this.lib.tracks.length) this.playback.tapPlay(); };
    // the focus ring only appears when tabbing through controls (see styles/tokens.css): pressing Tab counts as "keyboard navigation", moving the mouse / a finger ends it
    window.addEventListener("keydown", (e) => { if (e.key === "Tab") document.documentElement.classList.add("tabbing"); }, true);
    window.addEventListener("pointerdown", () => document.documentElement.classList.remove("tabbing"), true);
  }
  loadSettings() {
    try { return sanitizeSettings(JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null")); } catch { return { ...DEFAULT_SETTINGS }; }
  }
  saveSettings() { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings)); } catch {} }
  // Following the system text size (iOS: Settings → Display & Brightness → Text Size, or "Larger Text" in Accessibility):
  // -apple-system-body is 17px at the default size; a multiplier derived from it goes into --ts. The default is 1, leaving the layout unchanged.
  // Only "reading" text grows (titles, rows in settings, menus, captions…); fixed-size elements such as knob values, step buttons and the EQ stay; at most 1.35× so nothing bursts
  applyTextScale() {
    let ts = 1;
    if (isIos() && window.CSS && CSS.supports("font", "-apple-system-body")) {
      const probe = document.createElement("span");
      probe.style.cssText = "font: -apple-system-body; position: absolute; visibility: hidden; pointer-events: none;";
      probe.textContent = "x"; document.body.appendChild(probe);
      const px = parseFloat(getComputedStyle(probe).fontSize); probe.remove();
      if (px > 0) ts = Math.min(1.35, Math.max(0.85, px / 17));
    }
    const v = String(Math.round(ts * 100) / 100);
    if (document.documentElement.style.getPropertyValue("--ts") !== v) document.documentElement.style.setProperty("--ts", v);
  }
  applyLanguage() { setLanguage(this.settings.lang); this.panel.renderSettings(); this.detailView.renderLoop(); this.trackList.relabelRows(); }
  /** after every piece is built: draw the settings-related UI once, and hand the stored EQ, balance and metronome settings to the player (later in app.js's start-up order) */
  firstRender() {
    this.tempo.renderSync();
    this.queue.renderMode();
    this.panel.renderSettings();
    this.trackList.renderFilters();
    this.nowBar.updateBpmBadge();
    // hand the stored EQ, balance and metronome settings to the player right at the start (fine even if it is not initialised yet; they are applied on initialisation)
    this.sound.pushEq();
    this.player.setBalance(this.settings.balance);
    this.metro.vol = this.settings.metroVol;
    this.metro.setOn(this.settings.metro);
    this.panel.applyTheme();          // the page was already coloured by the settings long ago (theme-boot.js); check once more here and tell the native side (the app's status bar)
  }
}

Shell.uses = ["detailView","nowBar","panel","playback","queue","sound","tempo","trackList"];
Shell.shares = ["lib","metro","player","settings"];
