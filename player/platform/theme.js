// theme.js — whether it is dark or light now (the Appearance setting: auto = follow the system). The state lives in theme-boot.js (the first thing in <head>); this hands it to modules.
// DARK is used like matchMedia("(prefers-color-scheme: dark)"): DARK.matches, DARK.addEventListener("change", fn).
// Outside a page (tests in Node): falls back to the system query, and to light if there is none
const T = typeof window !== "undefined" ? window.appTheme : null;
const NONE = { matches: false, addEventListener() {}, removeEventListener() {} };
export const DARK = T ? T.query : typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : NONE;
/** apply the choice in settings: "auto" / "light" / "dark" */
export function setThemeMode(mode) { if (T) T.setMode(mode); }
