// save.js — handing a finished file to the user: written block by block, then saved the way this platform saves
// (the app: the system's share sheet or "where to save" picker; the browser: a download).
import { isNative, nativeSaveStream } from "./native.js";
import { t as tr } from "./i18n.js";

/**
 * Save while computing: after open, write each block as soon as it is computed (Uint8Array or ArrayBuffer), then end().
 * In the app each block goes straight into a temp file on the native side, so the file is never in memory; browsers have no such interface, so it is collected and handed to a download at the end (browsers spool large files to disk themselves)
 */
export async function openSave(name, type = "audio/wav") {
  if (isNative()) return await nativeSaveStream(name, type);
  const parts = [];
  return { async write(u8) { parts.push(u8); }, async end() { return saveBlob(name, new Blob(parts, { type })); } };
}
/** the browser's way of handing over a finished file: a download */
function saveBlob(name, blob) {
  if (window.__playerNoDownload) { window.__playerLastExport = { name, blob }; return true; }     // for tests: no real download
  const a = document.createElement("a"), url = URL.createObjectURL(blob);
  a.href = url; a.download = name; a.style.display = "none";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return true;
}
/** how "time taken" is written in the line shown after a save: to 0.1 s under a minute, min:sec beyond */
export const took = (ms) => `${tr("Took")} ${ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`}`;
