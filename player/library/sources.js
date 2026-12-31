// sources.js — where songs come from:
//   the system folder picker (showDirectoryPicker, Chrome / Edge on computers): the folder handle is stored in IndexedDB, so after a refresh one tap reopens it;
//   folders / files dragged into the window (computers, tablets): folders are expanded recursively;
//   <input webkitdirectory> / multiple file selection (phones and other browsers): the UI takes input.files directly.
//   in the app (the Capacitor shell): the native plugin shows the system folder picker and the native side remembers the folder (see native.js);
// All return an array of File (NativeFile, which looks like File, in the app); each File has webkitRelativePath ("folder/subfolder/song.mp3"), which the library uses for sorting, the folder view, and cache keys.
// A folder that can be read again without asking the user (picked or reopened here, or in the app) also comes with files.rescan(): the folder's files as they are now, or null when it may not be read any more.
// partial = true on the result: some of the folder could not be read, so a file that is missing from it is not necessarily gone.

import { isNative, nativePickFolder, nativeReopenFolder, nativeLastFolderName, nativeLastFolder } from "../platform/native.js";

const withPath = (file, path) => {
  if (file.webkitRelativePath !== path) try { Object.defineProperty(file, "webkitRelativePath", { value: path, configurable: true }); } catch {}
  return file;
};

// ---------------------------------------------------------------- the remembered folder (IndexedDB)
function metaDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("no idb"));
    const req = indexedDB.open("prostretch-meta", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("meta");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function meta(mode, fn) {
  try {
    const d = await metaDb();
    return await new Promise((resolve, reject) => {
      const tx = d.transaction("meta", mode), req = fn(tx.objectStore("meta"));
      tx.oncomplete = () => { d.close(); resolve(req && req.result); };
      tx.onerror = tx.onabort = () => { d.close(); reject(tx.error); };      // a failed commit only aborts
    });
  } catch { return undefined; }
}

/** other things remembered about folders (which songs are new, see new-songs.js) */
export const metaGet = (key) => meta("readonly", (s) => s.get(key));
export const metaPut = (key, value) => meta("readwrite", (s) => s.put(value, key));

export const canPickDirectory = () => isNative() || (typeof window !== "undefined" && typeof window.showDirectoryPicker === "function");

/** the system folder picker; remember this folder */
export async function pickDirectory() {
  if (isNative()) return await nativePickFolder();
  const handle = await window.showDirectoryPicker({ id: "prostretch-music", mode: "read" });
  await meta("readwrite", (s) => s.put(handle, "lastDirectory"));
  return await openHandle(handle);
}
/** the folder's files, with rescan (see the top of this file) */
async function openHandle(handle) {
  const files = await walkHandle(handle);
  files.rescan = async () => {
    if ((await handle.queryPermission({ mode: "read" })) !== "granted") return null;
    const again = await walkHandle(handle);
    if (again.missing) await handle.entries().next();      // files deleted meanwhile, or the whole drive gone? The latter fails here, so its songs are not taken for deleted
    return again;
  };
  return files;
}
/** the name of the last folder (null if none remembered) */
export async function lastDirectoryName() {
  if (isNative()) return await nativeLastFolderName();
  if (!canPickDirectory()) return null;
  const h = await meta("readonly", (s) => s.get("lastDirectory"));
  return h ? h.name : null;
}
/** the last folder: { name, exists, remembered }. exists = false and remembered: the app checked and it is gone (deleted, moved); the browser cannot check, so it is assumed to exist */
export async function lastDirectory() {
  if (isNative()) return await nativeLastFolder();
  const name = await lastDirectoryName();
  return { name, exists: !!name, remembered: !!name };
}
/** reopen the last folder (call within a tap: the browser asks for permission). If the folder is gone, throws an error with name = "FolderGoneError" */
export async function reopenLastDirectory() {
  if (isNative()) return await nativeReopenFolder();
  const handle = await meta("readonly", (s) => s.get("lastDirectory"));
  if (!handle) throw new Error("No remembered folder");
  if ((await handle.queryPermission({ mode: "read" })) !== "granted" && (await handle.requestPermission({ mode: "read" })) !== "granted") throw new Error("Permission denied");
  try { return await openHandle(handle); }
  catch (err) {
    if (err && err.name === "NotFoundError") { const e = new Error("The last folder can no longer be found"); e.name = "FolderGoneError"; throw e; }
    throw err;
  }
}
async function walkHandle(dir, prefix = dir.name, out = []) {
  for await (const [name, h] of dir.entries()) {
    if (name.startsWith(".")) continue;
    const path = `${prefix}/${name}`;
    // one entry that cannot be read (deleted or locked while walking, no permission) is left out; only the chosen folder itself failing fails the walk
    const left = (err) => { if (err && err.name === "NotFoundError") out.missing = true; else out.partial = true; return null; };
    if (h.kind === "directory") await walkHandle(h, path, out).catch(left);
    else { const file = await h.getFile().catch(left); if (file) out.push(withPath(file, path)); }
  }
  return out;
}

// ---------------------------------------------------------------- dragged in
/** the drop event's DataTransfer → an array of File (folders expanded recursively) */
export async function filesFromDrop(dt) {
  const entries = [...(dt.items || [])].map((it) => (it.kind === "file" && it.webkitGetAsEntry ? it.webkitGetAsEntry() : null)).filter(Boolean);
  if (!entries.length) return [...(dt.files || [])];
  const out = [];
  for (const e of entries) await walkEntry(e, e.name, out);
  return out;
}
async function walkEntry(entry, path, out) {
  if (entry.name.startsWith(".")) return;
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject)).catch(() => null);
    if (file) out.push(withPath(file, path));
    return;
  }
  const reader = entry.createReader();
  for (;;) {                                         // readEntries returns at most 100 at a time; read until it returns none
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject)).catch(() => []);
    if (!batch.length) break;
    for (const e of batch) await walkEntry(e, `${path}/${e.name}`, out);
  }
}
