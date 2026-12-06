// folder-db.js — the library file in the folder (app only): analysis results and the user's per-song settings, stored in the folder the user chose, so they travel with it.
//
// Why: the app's own storage (IndexedDB, localStorage) identifies songs by "folder name/path + size + modification time". When the user moves or renames the folder,
// switches phones, or deletes and reinstalls the app, what the app stored no longer matches: hundreds of songs need re-analysis and the beats they aligned are gone.
// So each folder gets a .prostretch.json at its root (dot-prefixed: hidden in the system Files app, and it moves with the folder):
//   songs["subfolder/song.mp3|size"] = { m: the file's modification time (recorded only: matching does not use it), a: analysis result (the same fields as in IndexedDB), u: the user's settings }
// Songs are matched by "relative path within the folder + size": without the outermost folder's name (so a rename still matches), ignoring modification time (it often changes when copied to another device).
// If the relative path does not match (the song moved to another subfolder), match by "file name + size", accepting only a unique match.
//
// The app's own storage stays primary (fast, available offline); this file is the copy that travels with the folder: when a folder is opened, what the app lacks is filled in from here,
// and what the app has but the file lacks (or has an older version of) is written back. Where both have user settings, the newer one by modification time (u.at) wins.
//
// Reading and writing are handled outside (by the native plugin in the app): new FolderDb({ read: () => text | null, write: (text) => … }).
// If reading fails (the file exists but cannot be read), nothing is written this time, so another device's data is not overwritten; if it reads but is corrupt, treat it as absent and rebuild.

export const LIBRARY_FILE = ".prostretch.json";
const FORMAT = "prostretch-library", VERSION = 1;
const SLOW = 10000, FAST = 1500;          // how long to wait before writing back (ms): analysis results arrive one song at a time, so batch them; user settings a little sooner

/** relative path within the folder (without the outermost folder's name) + size */
export function relKey(path, size) {
  const p = String(path || ""), i = p.indexOf("/");
  return `${i >= 0 ? p.slice(i + 1) : p}|${Number(size) || 0}`;
}
/** file name + size (used when a song moved to another subfolder) */
const nameKey = (key) => { const bar = key.lastIndexOf("|"), path = key.slice(0, bar); return `${path.slice(path.lastIndexOf("/") + 1)}|${key.slice(bar + 1)}`; };

const num = (x) => (typeof x === "number" && Number.isFinite(x) ? x : null);
const int = (x, lo, hi) => (Number.isInteger(x) && x >= lo && x <= hi ? x : null);
const MAX_BEATS = 100000, MAX_TEXT = 200;
/** the note a finished analysis carries when it found no beat (the only text a stored result can have; the list shows it, see i18n.js) */
export const NO_BEAT = "No beat detected";
/**
 * A stored analysis result as plain checked values, or null when it is not one. The file travels between devices and people, so nothing in it is trusted:
 * numbers must be finite numbers, the beat table finite and strictly increasing, the status that of a result, the options tag a short string, the note the one known text.
 * Unknown fields are dropped.
 */
export function cleanAnalysis(a) {
  if (!a || typeof a !== "object" || Array.isArray(a) || !Number.isInteger(a.v)) return null;
  if (a.status !== "done") return null;          // only results are stored here (a failure may be one device's alone)
  const bpm = num(a.bpm);
  if (bpm !== null && !(bpm > 0 && bpm < 1000)) return null;
  let beats = null;
  if (Array.isArray(a.beats) && a.beats.length >= 2 && a.beats.length <= MAX_BEATS) {
    beats = a.beats;
    for (let k = 0; k < beats.length; k++) if (num(beats[k]) === null || (k > 0 && !(beats[k] > beats[k - 1]))) { beats = null; break; }
  }
  const lufs = num(a.lufs), duration = num(a.duration);
  return {
    v: a.v, sig: typeof a.sig === "string" ? a.sig.slice(0, MAX_TEXT) : "", status: "done", bpm,
    anchor: num(a.anchor), beatsPerBar: int(a.beatsPerBar, 1, 64) ?? 4, barOffset: int(a.barOffset, -64, 64), halfShift: a.halfShift === true, beats, energy: num(a.energy),
    ...(lufs !== null ? { lufs } : {}), ...(duration !== null && duration >= 0 ? { duration } : {}), error: a.error === NO_BEAT ? NO_BEAT : "",
  };
}

export const emptyLibrary = () => ({ format: FORMAT, version: VERSION, songs: {} });
/** text read → library (no text: empty). An unrecognised format (a future version, something else) returns null: neither read nor written */
export function parseLibrary(text) {
  if (text == null || text === "") return emptyLibrary();
  const d = JSON.parse(text);
  if (!d || d.format !== FORMAT || !(d.version >= 1) || d.version > VERSION || !d.songs || typeof d.songs !== "object" || Array.isArray(d.songs)) return null;
  const songs = {};
  for (const [k, e] of Object.entries(d.songs)) if (e && typeof e === "object" && !Array.isArray(e) && k.includes("|")) songs[k] = e;
  return { ...d, songs };
}

export class FolderDb {
  constructor({ read, write, onerror = null }) {
    this.read = read; this.write = write; this.onerror = onerror;
    this.data = emptyLibrary();
    this.writable = false;                // only write if reading succeeded (or the file did not exist)
    this.keys = new Map();                // a library song (track) → its key in the file
    this.dirty = false; this.timer = 0; this.due = Infinity; this.closed = false; this.writing = null;
  }
  async open() {
    let text;
    try { text = await this.read(); }
    catch (err) { this.writable = false; if (this.onerror) this.onerror(err, "read"); return this; }      // the file exists but cannot be read: do not write this time
    let d;
    try { d = parseLibrary(text); }
    catch (err) { d = emptyLibrary(); if (this.onerror) this.onerror(err, "parse"); }                       // read but corrupt (a write was interrupted): rebuild; the app's copy fills it back in
    if (d) { this.data = d; this.writable = true; }
    return this;
  }
  /**
   * Which entry in the file each song of this batch (library tracks: { path, file: { size } }) matches. Matching relative paths are used directly; the rest are matched by file name + size
   * (only when there is exactly one in the file and in this batch); a match is moved to the new key (written back under the new path next time)
   */
  attach(tracks) {
    this.keys = new Map();
    const songs = this.data.songs, want = new Map();
    for (const t of tracks) { const k = relKey(t.path, t.file && t.file.size); this.keys.set(t, k); want.set(k, t); }
    const spare = new Map(), seen = new Map();                 // entries in the file not matched directly by this batch: by file name + size
    for (const k of Object.keys(songs)) if (!want.has(k)) { const n = nameKey(k); spare.set(n, spare.has(n) ? null : k); }
    for (const [k] of want) if (!songs[k]) { const n = nameKey(k); seen.set(n, seen.has(n) ? null : k); }
    for (const [n, k] of seen) {
      const old = spare.get(n);
      if (k && old) { songs[k] = songs[old]; delete songs[old]; this.dirty = true; }
    }
    if (this.dirty) this._schedule(SLOW);
  }
  _entry(t) { const k = this.keys.get(t); return k ? this.data.songs[k] || null : null; }
  /** this song's stored analysis result, checked field by field (null if none, or not a valid one); the library itself checks whether the version and options match */
  analysis(t) { const e = this._entry(t); return e ? cleanAnalysis(e.a) : null; }
  /** this song's stored user settings { bpm, beat, pin, at } (null if none) */
  user(t) { const e = this._entry(t); return e && e.u && typeof e.u === "object" ? e.u : null; }
  /** a = null: this song's result is no longer wanted (the cache was cleared; it will be measured again) */
  putAnalysis(t, a) { this._put(t, (e) => { if (a) e.a = a; else delete e.a; }, SLOW); }
  /** u = this song's settings, always a whole record: after a reset it is one with everything empty and a time, so an older copy does not come back (see record in song-prefs.js) */
  putUser(t, u) { this._put(t, (e) => { e.u = u; }, FAST); }
  _put(t, fn, wait) {
    const k = this.keys.get(t);
    if (!k || this.closed) return;
    const e = this.data.songs[k] || (this.data.songs[k] = {});
    fn(e);
    if (t.file && t.file.lastModified) e.m = t.file.lastModified;
    if (!e.a && !e.u) delete this.data.songs[k];
    this.dirty = true;
    this._schedule(wait);
  }
  _schedule(wait) {
    if (!this.writable || this.closed) return;
    const at = Date.now() + wait;
    if (this.timer && at >= this.due) return;
    clearTimeout(this.timer);
    this.due = at;
    this.timer = setTimeout(() => { this.timer = 0; this.due = Infinity; this.flush(); }, wait);
  }
  /** write back right away (if anything changed). Called before the page goes to the background and before switching folders */
  async flush() {
    clearTimeout(this.timer); this.timer = 0; this.due = Infinity;
    if (!this.dirty || !this.writable) return;
    if (this.writing) { await this.writing.catch(() => {}); if (!this.dirty) return; }
    this.dirty = false;
    const text = JSON.stringify({ ...this.data, format: FORMAT, version: VERSION, app: "ProStretch", saved: new Date().toISOString() });
    this.writing = Promise.resolve().then(() => this.write(text));
    try { await this.writing; }
    catch (err) { this.dirty = true; this.writable = false; if (this.onerror) this.onerror(err, "write"); }      // cannot write (no permission or similar): stop trying for the folder opened this time
    finally { this.writing = null; }
  }
  /** no longer needed (folder switched): write what is pending first, then never write again */
  async close() { const p = this.flush(); this.closed = true; await p; }
}
