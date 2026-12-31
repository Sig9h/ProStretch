// native.js — inside the app (the Capacitor shell, see ../app) this borrows native capabilities; in the browser none of it is used.
//
//   Choosing folders: the web page in the app has no system folder picker, so it goes to the native plugin ProStretchFolder (in app/ios, app/android),
//     which shows the system folder picker, lists the songs inside (name, relative path, size, modification time) and remembers the folder, so it reopens with one tap the next time the app opens.
//   Reading songs: whole songs are not moved across the JS bridge (base64 of several MB is slow); each song gets a URL the page can fetch directly:
//     iOS     Capacitor's own file URL (capacitor://localhost/_capacitor_file_/…)
//     Android a URL the plugin handles itself (https://localhost/_prostretch_doc/?u=content://…), supporting partial reads (Range)
//   If that URL cannot be read, it falls back to the plugin's readRange (base64, slower but always works).
//   Haptics: the system haptic engine, through the app's own plugin (nativeHaptic), not the web page's navigator.vibrate.
//   Background (iOS): while a song plays, the native side plays inaudible silence in the app's own process, so the system is less likely to suspend the app (nativeKeepAlive).
//
// NativeFile looks like a browser File: name, size, lastModified, type, webkitRelativePath, arrayBuffer(), slice(a, b).arrayBuffer(),
// so the library, tag reading and decoding need no changes.

const cap = typeof globalThis !== "undefined" ? globalThis.Capacitor : undefined;
/** whether it runs inside the app */
export const isNative = () => !!(cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform());
export const platform = () => (isNative() ? cap.getPlatform() : "web");
/** iPhone / iPad, in the app or in a browser (an iPad's browser may present itself as a Mac: told apart by its touch screen) */
export const isIos = () => platform() === "ios" || /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/** call a native plugin method (no bundler: straight through the bridge Capacitor injects) */
export function callNative(plugin, method, options = {}) {
  if (!isNative()) return Promise.reject(new Error("Not running in the app"));
  if (typeof cap.nativePromise === "function") return cap.nativePromise(plugin, method, options);
  const p = cap.Plugins && cap.Plugins[plugin];
  if (p && typeof p[method] === "function") return p[method](options);
  return Promise.reject(new Error(`Native plugin ${plugin} is missing`));
}

const MIME = { mp3: "audio/mpeg", m4a: "audio/mp4", mp4: "audio/mp4", aac: "audio/aac", flac: "audio/flac", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/ogg", aif: "audio/aiff", aiff: "audio/aiff", caf: "audio/x-caf" };
let rangeOk = null;                                  // whether this platform's URLs support partial reads (known after the first read)
const whole = new Map();                             // without Range support, the whole song most recently read (reading tags takes several pieces; do not read the whole song for each)

function b64ToBuffer(s) {
  const bin = atob(s || ""), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

export class NativeFile {
  constructor({ url, path, size, mtime }) {
    this.uri = url;
    this.webkitRelativePath = path;
    this.name = path.slice(path.lastIndexOf("/") + 1);
    this.size = Number(size) || 0;
    this.lastModified = Math.round(Number(mtime) || 0);
    this.type = MIME[this.name.slice(this.name.lastIndexOf(".") + 1).toLowerCase()] || "";
    this.src = platform() === "android" ? `${location.origin}/_prostretch_doc/?u=${encodeURIComponent(url)}` : cap.convertFileSrc(url);
  }
  async arrayBuffer() {
    if (whole.has(this.uri)) return whole.get(this.uri).slice(0);
    try {
      const res = await fetch(this.src);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.arrayBuffer();
    } catch {
      const r = await callNative("ProStretchFolder", "readRange", { url: this.uri, offset: 0, length: -1 });
      return b64ToBuffer(r.data);
    }
  }
  slice(start = 0, end = this.size) {
    const a = Math.max(0, Math.min(this.size, start)), b = Math.max(a, Math.min(this.size, end));
    return { size: b - a, arrayBuffer: () => this._range(a, b) };
  }
  async _range(a, b) {
    if (b <= a) return new ArrayBuffer(0);
    if (whole.has(this.uri)) return whole.get(this.uri).slice(a, b);
    if (rangeOk !== false) {
      try {
        const res = await fetch(this.src, { headers: { Range: `bytes=${a}-${b - 1}` } });
        if (res.status === 206) { rangeOk = true; return await res.arrayBuffer(); }
        if (res.ok) {                                // got the whole song: remember it and cut the following pieces from it
          rangeOk = false;
          const buf = await res.arrayBuffer();
          remember(this.uri, buf);
          return buf.slice(a, b);
        }
      } catch { /* the URL cannot be read: go through the plugin */ }
    }
    const r = await callNative("ProStretchFolder", "readRange", { url: this.uri, offset: a, length: b - a });
    return b64ToBuffer(r.data);
  }
}
function remember(uri, buf) {
  whole.set(uri, buf);
  while (whole.size > 3) whole.delete(whole.keys().next().value);
}

// The result of opening a folder carries a token (the native side issues a new one every time a folder is opened): it is passed along when reading or writing the folder's library file,
// and if another folder has been opened meanwhile the native side does not write (so the previous folder's data never ends up in the new one)
// With a token the files also get rescan() (see sources.js)
const toFiles = (r) => {
  const out = r && Array.isArray(r.files) ? r.files.map((f) => new NativeFile(f)) : [];
  if (r && r.token) { out.token = r.token; out.rescan = () => nativeRescanFolder(r.token); }
  if (r && r.partial) out.partial = true;
  return out;
};
const abort = (err) => {
  const msg = String((err && (err.code || err.message)) || err);
  if (/CANCEL/i.test(msg)) { const e = new Error("Cancelled"); e.name = "AbortError"; throw e; }
  throw err;
};

/** show the system folder picker and return the songs inside (an array of NativeFile); the native side remembers the folder */
export async function nativePickFolder() {
  try { return toFiles(await callNative("ProStretchFolder", "pickFolder")); } catch (err) { return abort(err); }
}
/** iOS app only: show the system song picker directly (the web file input on iOS first asks "Photo Library / Take Photo / Choose Files", an extra step that does not fit) */
export const canNativePickFiles = () => platform() === "ios";
/** show the system song picker (multiple = false allows one song), returns an array of NativeFile; "the last folder" is not changed.
 *  replace = true: these songs become the list, so the copies made for the previous list can go; false: the list stays, and so do its copies */
export async function nativePickFiles(multiple = true, replace = true) {
  try { return toFiles(await callNative("ProStretchFolder", "pickFiles", { multiple, replace })); } catch (err) { return abort(err); }
}
/** reopen the last folder. If it is gone (deleted, moved), throws an error with name = "FolderGoneError" */
export async function nativeReopenFolder() {
  try { return toFiles(await callNative("ProStretchFolder", "reopenFolder")); }
  catch (err) { throw goneOr(err); }
}
/** the songs in the folder in use as they are now (an array of NativeFile). Only lists: the folder in use and its token stay. Fails if another folder has been opened meanwhile */
export async function nativeRescanFolder(token) { return toFiles(await callNative("ProStretchFolder", "rescanFolder", { token })); }
const goneOr = (err) => {
  if (/GONE/.test(String((err && (err.code || err.message)) || err))) { const e = new Error("The last folder can no longer be found"); e.name = "FolderGoneError"; return e; }
  return err;
};
/** the last folder: { name, exists, remembered } (remembered = a folder was remembered; name = null when the name is unknown) */
export async function nativeLastFolder() {
  try {
    const r = await callNative("ProStretchFolder", "lastFolderName");
    const name = (r && r.name) || null;
    return { name, exists: r ? r.exists !== false && !!name : false, remembered: r && r.remembered != null ? !!r.remembered : !!name };
  } catch { return { name: null, exists: false, remembered: false }; }
}
/** the name of the last folder (null if none) */
export async function nativeLastFolderName() { return (await nativeLastFolder()).name; }

/**
 * The library file in the folder in use (.prostretch.json, see folder-db.js): the text read, null if there is no such file.
 * If the file exists but cannot be read (a cloud file not downloaded yet, for example) it throws; do not write to it that time, so another device's data is not overwritten
 */
export async function nativeReadLibrary(token) { const r = await callNative("ProStretchFolder", "readLibrary", { token }); return r && typeof r.data === "string" ? r.data : null; }
/** write the library file (replacing it entirely). Without write permission (Android granted read only): throws an error with code = "DENIED"; picking the folder again fixes it */
export async function nativeWriteLibrary(text, token) { await callNative("ProStretchFolder", "writeLibrary", { data: text, token }); }

/**
 * System haptics, the system's three feedback kinds with their shapes and intensities: "selection", an impact ("light" / "medium" / "heavy" / "rigid" / "soft"),
 * or a notification ("success" / "warning" / "error"); see haptics.js for which one means what. Returns whether it was sent
 */
export function nativeHaptic(kind, intensity = 1) {
  if (!isNative()) return false;
  callNative("ProStretchFolder", "haptic", { kind, intensity }).catch(() => {});
  return true;
}

/**
 * Android app: report "what is playing" to the system (audio controls on the notification / lock screen, headphone keys). The WebView does not post notifications for the page's Media Session,
 * so the native side runs its own MediaSession (ProStretchMediaService.java); keys pressed on the system come back as window's prostretchmedia event.
 * info = { title, artist, album, duration, position, rate, playing, artId, art }; art (a data: URL) only when the cover changes. null = no song any more
 */
export function nativeNowPlaying(info) {
  if (platform() !== "android") return false;
  if (info) callNative("ProStretchFolder", "nowPlaying", info).catch(() => {}); else callNative("ProStretchFolder", "nowPlayingStop", {}).catch(() => {});
  return true;
}

/**
 * iOS app: while a song plays, the app's own process "plays" too (the native side plays inaudible silence); stopped on pause.
 * The page's sound is played by WebKit in another process; with sound playing in the app process itself, the system is less likely to suspend the app in the background.
 * "Now playing" on the lock screen is still provided by the page's Media Session (WebKit hands it to the system).
 */
export function nativeKeepAlive(playing) {
  if (platform() !== "ios") return false;
  callNative("ProStretchFolder", "setPlaying", { playing: !!playing }).catch(() => {});
  return true;
}

/**
 * App: hand the Appearance setting (auto / light / dark) to the native side; dark = whether it is actually dark now.
 * iOS: the whole app (status bar, system alerts, the page's prefers-color-scheme) follows it, auto = follow the system;
 * Android: only the brightness of the status bar and navigation bar icons changes (the UI is not rebuilt, so a playing song is not interrupted). Does nothing in the browser
 */
export function nativeAppearance(mode, dark) {
  if (!isNative()) return;
  callNative("ProStretchFolder", "setAppearance", { mode, dark: !!dark }).catch(() => {});
}

/** ask the native side in the app: the safe areas on the four screen edges (pt, iOS only; WebKit's env(safe-area-inset-*) occasionally reports 0, this is the fallback)
 *  and the screen / window corner radius (measured by the system, iOS 26+, Android 12+). Returns null on the web */
export async function nativeSafeArea() {
  if (platform() !== "ios" && platform() !== "android") return null;
  try { return await callNative("ProStretchFolder", "safeArea", {}); } catch { return null; }
}

const SAVE_PIECE = 384 * 1024;                        // bytes handed to the native side per call: 384 KB (a multiple of 3, so the base64 has no padding)
/**
 * Hand a file to the system to save, writing while computing: open first, write each piece (Uint8Array) as soon as it is computed, and end() shows the panel. The whole file is never in memory.
 * @returns {Promise<{ write(u8: Uint8Array): Promise<void>, end(): Promise<boolean> }>}   end returns false = the user cancelled
 */
export async function nativeSaveStream(name, type = "application/octet-stream") {
  await callNative("ProStretchFolder", "saveBegin", { name, type });
  let left = new Uint8Array(0);                       // the leftover from last time that did not make a full piece
  const send = async (u8) => {
    let bin = "";
    for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    await callNative("ProStretchFolder", "saveChunk", { data: btoa(bin) });
  };
  return {
    async write(u8) {
      let buf = u8;
      if (left.length) { buf = new Uint8Array(left.length + u8.length); buf.set(left); buf.set(u8, left.length); }
      let off = 0;
      for (; off + SAVE_PIECE <= buf.length; off += SAVE_PIECE) await send(buf.subarray(off, off + SAVE_PIECE));
      left = buf.slice(off);
    },
    async end() {
      if (left.length) { await send(left); left = new Uint8Array(0); }
      const r = await callNative("ProStretchFolder", "saveEnd", {});
      return !(r && r.cancelled);
    },
  };
}
