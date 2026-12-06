// diag.js — the diagnostic log (web side). The native side keeps a text file (iOS: ProStretchLog in ProStretchFolderPlugin.swift; Android: ProStretchLog.java)
// recording exceptions the app did not catch, memory warnings, and whether the system killed the web process. This adds what the web page itself knows:
//   · what step it was at (note): changing songs, starting / finishing a separation, processing stems, exporting…; when the web process suddenly dies, the last lines say "what it was doing"
//   · uncaught script errors (window's error / unhandledrejection)
// No song titles, file names or similar content (only lengths, sizes, parameters; error messages go through scrub first): this log may be sent to the developer.
// In the browser there is no native layer: only the last two hundred lines are kept in memory (and settings do not show this item).
import { isNative, callNative } from "./native.js";

const ring = [];
let queue = Promise.resolve();
/**
 * Take out of a line what could name a song or a file. Error messages are logged as they come, and those of a failed read carry the name:
 * the system's own messages quote it (“…”, 「…」), others give the file's address (content://…, capacitor://…) or its path.
 * Addresses keep their scheme, paths and quoted names become "…". Plain quotes are left alone: script errors use them for code ('port', "x is not a function")
 */
function scrub(text) {
  return String(text)
    .replace(/\b(file|content|capacitor):\/\/[^\n]*/gi, "$1://…")              // a file's address may hold spaces: the rest of the line goes with it
    .replace(/\b([a-z][a-z0-9+.-]*):\/\/[^\s"'<>)]*/gi, "$1://…")
    .replace(/[“「『«][^”」』»\n]*[”」』»]/g, "…")
    .replace(/(^|[\s:=(])\/(?:[^\s\/:][^\/\n:]*\/)+[^\n:]*/g, "$1…");
}
/** log one line */
export function note(text) {
  // Android's WebView can report how much script heap is in use (iOS's WebKit cannot): appended to every line, to see which step made it grow
  const pm = typeof performance !== "undefined" && performance.memory, heap = pm && pm.usedJSHeapSize ? `  [heap ${Math.round(pm.usedJSHeapSize / 1048576)} MB]` : "";
  const line = scrub(text).slice(0, 600) + heap;
  ring.push(`${new Date().toISOString()}  ${line}`); if (ring.length > 200) ring.shift();
  if (isNative()) queue = queue.then(() => callNative("ProStretchFolder", "logAdd", { text: line })).catch(() => {});
}
/** the whole log (text) */
export async function readLog() {
  if (!isNative()) return ring.join("\n");
  await queue;
  try { return (await callNative("ProStretchFolder", "logRead", {})).text || ""; } catch { return ring.join("\n"); }
}
export async function clearLog() { ring.length = 0; if (isNative()) { await queue; await callNative("ProStretchFolder", "logClear", {}).catch(() => {}); } }
/**
 * Called once when the page starts: tell the native side "I have started", and ask whether the previous run ended abnormally.
 * @returns {Promise<{ abnormal: "page" | "app" | null, background: boolean, reason: string }>}
 */
export async function startSession() {
  window.addEventListener("error", (e) => note(`script error ${e.message || ""} @ ${String(e.filename || "").split("/").pop()}:${e.lineno || 0}`));
  window.addEventListener("unhandledrejection", (e) => { const r = e.reason; note(`unhandled promise rejection ${r && r.message ? r.message : String(r)}`.slice(0, 400)); });
  document.addEventListener("visibilitychange", () => note(document.hidden ? "went to background" : "came to foreground"));
  if (!isNative()) return { abnormal: null, background: false, reason: "" };
  // say so when leaving the page normally (almost never happens in the app): starting again without having said it = the web process died midway
  window.addEventListener("pagehide", () => { callNative("ProStretchFolder", "logSession", { state: "hide" }).catch(() => {}); });
  try {
    const r = await callNative("ProStretchFolder", "logSession", { state: "start" });
    const mem = navigator.deviceMemory ? ` · device memory ${navigator.deviceMemory} GB` : "";
    note(`page start ${document.querySelector('meta[name="app-build"]')?.content || ""}${mem}`);
    return { abnormal: r.abnormal || null, background: !!r.background, reason: r.reason || "" };
  } catch { return { abnormal: null, background: false, reason: "" }; }       // the native side did not answer: nothing known about the last run
}
