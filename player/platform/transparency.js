// transparency.js — the system's Reduce Transparency inside the iOS app.
// WebKit (Safari, and the web view the iOS app runs in) has no prefers-reduced-transparency media query, so a web page there cannot see the setting.
// In the iOS app the native plugin reports it (ProStretchFolder.reduceTransparency at start, the prostretchtransparency event on window when it changes).
// The value goes on <html class="reduce-transparency"> (accessibility.css gives that class the media query's rules) and to the glass engines (glass.js).
// REDUCE_TRANSPARENCY is used like matchMedia("(prefers-reduced-transparency: reduce)"): .matches, addEventListener("change", fn).
// Anywhere else (browsers, the Android app) it is null and nothing here runs: where the media query exists, the style sheet and the glass engine read it directly.
import { callNative, platform } from "./native.js";

export const REDUCE_TRANSPARENCY = platform() === "ios" ? follow() : null;

function follow() {
  const subs = [];
  let on = false;
  const set = (value) => {
    if (value === on) return;
    on = value;
    document.documentElement.classList.toggle("reduce-transparency", on);
    for (const fn of subs.slice()) { try { fn(); } catch (err) { console.error(err); } }
  };
  window.addEventListener("prostretchtransparency", (e) => set(!!e.reduce));
  callNative("ProStretchFolder", "reduceTransparency").then((r) => set(!!(r && r.reduce)), () => {});
  return {
    get matches() { return on; },
    addEventListener(type, fn) { if (type === "change") subs.push(fn); },
    removeEventListener(type, fn) { const i = subs.indexOf(fn); if (i >= 0) subs.splice(i, 1); },
  };
}
