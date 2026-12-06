// song-prefs.js — each song's own settings: a BPM the user edited, adjusted beats (offset, first beat, beats per bar, off-beat), a pinned beat grid, saved loop points.
//
// All stored in localStorage by the file's cache key (track.key), separate from the analysis cache: re-measuring with a new version, changing the fix options or clearing the cache never touches them.
// A folder chosen in the app also carries a library file (folder-db.js): every item here is written there too, with "when it was changed", so it survives a new phone or a reinstall;
// when a folder is opened the two sides compare times and the newer one wins (syncFolder).
//
// This class only handles data: store, fetch, whether to pin a grid, and syncing with the folder's copy. What the UI must update (that row of the list, the sync multiplier, the metronome) is done by the UI pieces (beats.js and others),
// which call the methods here and decide what to refresh from the return values.
import { needsPin, gridPin, sanitizePin, sanitizeLoops, SONG_BPM_MIN, SONG_BPM_MAX } from "../core.js";

export const PREF_KEYS = { beat: "prostretch-beat-offsets", bpm: "prostretch-bpm-fix", pin: "prostretch-grid-pins", loops: "prostretch-loops", at: "prostretch-user-at" };

/** the page's localStorage, or null where there is none or the browser refuses access to it (site data blocked: merely reading the property throws) */
function pageStorage() { try { return typeof localStorage !== "undefined" ? localStorage : null; } catch { return null; } }

export class SongPrefs {
  /** @param {{ storage?: Storage | null }} o storage defaults to localStorage (tests can substitute a fake; it also works without storage, just without remembering) */
  constructor({ storage = pageStorage() } = {}) {
    this.storage = storage;
    /** the library file of the folder in use (only for folders chosen in the app; set by picker.js when the folder changes) */
    this.folderDb = null;
    this.beats = this._read(PREF_KEYS.beat);              // key → { ms, bar, per, barBpm?, half? }
    this.bpm = this._read(PREF_KEYS.bpm);                 // key → manually edited BPM
    this.pins = {};                                       // key → the pinned beat grid (why pin: see gridPin in core.js)
    for (const [k, v] of Object.entries(this._read(PREF_KEYS.pin))) { const p = sanitizePin(v); if (p) this.pins[k] = p; }
    this.loops = {};                                      // key → [{ a, b }] (loops "saved" in the detail view)
    for (const [k, v] of Object.entries(this._read(PREF_KEYS.loops))) { const l = sanitizeLoops(v); if (l.length) this.loops[k] = l; }
    this.at = this._read(PREF_KEYS.at);                   // key → when it was last changed (compared with the folder's copy to see which is newer)
  }
  /** read one item: broken data (not JSON, not an object) counts as empty */
  _read(key) {
    try { const v = JSON.parse((this.storage && this.storage.getItem(key)) || "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; }
  }
  _write(key, value) { try { if (this.storage) this.storage.setItem(key, JSON.stringify(value)); } catch { /* storage full / not allowed: not remembered this time */ } }

  // ---- beats
  /**
   * This song's manual beat settings: { ms offset (ms), bar which beat is the first of the bar (null if not set), per beats per bar (null if not set),
   * barBpm the grid's BPM when the first beat was chosen, half off-beat: true = shift the grid by half a beat, false = do not, null = follow detection (half-beat fix) }.
   * bar is counted on the grid at that time: with sync on and half / double time alignment the grid's beats are twice as dense / sparse as the song's own, and beat 2 is beat 1 when not aligned.
   * So barBpm must be recorded: otherwise, when the alignment changes (sync off, a different target BPM), the first beat lands on another beat; entries without it are taken as counted at the song's own BPM
   */
  beat(t) {
    const v = t ? this.beats[t.key] : null;
    return v && typeof v === "object" ? { ms: Number.isFinite(v.ms) ? v.ms : 0, bar: Number.isInteger(v.bar) ? v.bar : null, per: Number.isInteger(v.per) && v.per >= 1 && v.per <= 16 ? v.per : null, barBpm: v.barBpm > 0 ? v.barBpm : null, half: typeof v.half === "boolean" ? v.half : null }
      : { ms: 0, bar: null, per: null, barBpm: null, half: null };
  }
  offset(t) { return this.beat(t).ms; }
  /**
   * Change the beat settings (only the given items), and decide from the new settings whether the grid should be pinned.
   * Returns released: this change unpinned the grid (the song returns to the library's current analysis; the caller must update the list, the sync multiplier and the metronome accordingly).
   * "Changed" is not recorded here: the caller calls touched(t) after refreshing the UI
   */
  setBeat(t, patch = {}) {
    if (!t) return { released: false };
    const old = this.beat(t);
    let { ms = old.ms, bar = old.bar, per = old.per, barBpm = old.barBpm, half = old.half } = patch;
    ms = Math.round(ms);
    if (!ms && bar == null && per == null && half == null) delete this.beats[t.key];
    else this.beats[t.key] = { ms, bar, per, ...(bar != null && barBpm > 0 ? { barBpm: Math.round(barBpm * 1000) / 1000 } : {}), ...(half != null ? { half } : {}) };
    this._write(PREF_KEYS.beat, this.beats);
    return { released: this.syncPin(t) && !this.pins[t.key] };
  }

  // ---- pinned grid
  /** the grid-related parts of this song's analysis (anchor, beats, detectedBpm…): the pinned copy if pinned, otherwise the library's current one */
  ana(t) { return (t && this.pins[t.key]) || t; }
  pinned(t) { return !!(t && this.pins[t.key]); }
  /**
   * After the user's own beat settings change: if it needs pinning and is not pinned, pin the current grid (not pinned yet, so the current grid is exactly what the user just aligned to); if it no longer needs pinning, unpin.
   * returns whether anything changed
   */
  syncPin(t) {
    const need = needsPin(this.beat(t)), has = !!this.pins[t.key];
    if (need === has) return false;
    if (need) this.pins[t.key] = gridPin(t); else delete this.pins[t.key];
    this._write(PREF_KEYS.pin, this.pins);
    return true;
  }

  // ---- BPM
  /** whether the BPM was edited manually */
  hasBpm(t) { return !!t && this.bpm[t.key] > 0; }
  /** record a manually edited BPM (0 / omitted = drop it and go back to the detected value). Only stores it; applying it to the song is applyBpm */
  setBpm(t, bpm) {
    if (!t) return;
    if (bpm > 0) this.bpm[t.key] = Math.round(Math.min(SONG_BPM_MAX, Math.max(SONG_BPM_MIN, bpm)) * 100) / 100; else delete this.bpm[t.key];
    this._write(PREF_KEYS.bpm, this.bpm);
  }
  /**
   * Write the BPM this song should use onto it (reapplied every time the library writes a detected value): t.bpm, t.bpmFrom (manual / tag / auto), t._auto (detected), t._fixed.
   * Priority: the user's edit > the BPM written in the song file (useTag = "Prefer BPM from song tags" is on in settings) > the measured one
   */
  applyBpm(t, useTag) {
    if (!t) return;
    // offset / first beat adjusted but not pinned yet (for example read in from a folder without a grid): pin it to the analysis once that arrives
    if (!this.pins[t.key] && (t.status === "done" || t.status === "failed") && needsPin(this.beat(t)) && this.syncPin(t)) this.touched(t);
    t._auto = this.ana(t).detectedBpm ?? null;            // detected value (the library keeps its own copy, not overwritten below; a pinned song uses the value from when it was pinned)
    const f = this.bpm[t.key], tag = useTag && t.tagBpm > 0 ? t.tagBpm : 0;
    if (f > 0) { t.bpm = t._fixed = f; t.bpmFrom = "manual"; }
    else if (tag > 0) { t.bpm = t._fixed = tag; t.bpmFrom = "tag"; }
    else { t._fixed = null; t.bpm = t._auto ?? null; t.bpmFrom = "auto"; }
  }

  // ---- loop points
  loopsOf(t) { return (t && this.loops[t.key]) || []; }
  /** replace with this set of loop points (already sanitised; empty = all deleted). "Changed" is not recorded: the caller calls touched next */
  setLoops(t, list) {
    if (list.length) this.loops[t.key] = list; else delete this.loops[t.key];
    this._write(PREF_KEYS.loops, this.loops);
  }

  // ---- travelling with the folder
  /** whether this song has its own settings */
  has(t) { return this.bpm[t.key] > 0 || this.beats[t.key] != null || this.pins[t.key] != null || this.loops[t.key] != null; }
  /** The copy written to the folder. Written even when everything is gone (all four null), so an older copy from another device does not come back */
  record(t, at) { return { bpm: this.bpm[t.key] > 0 ? this.bpm[t.key] : null, beat: this.beats[t.key] ?? null, pin: this.pins[t.key] ?? null, loops: this.loops[t.key] ?? null, at }; }
  /** the user changed this song's own settings: record the time and write it to the folder's library file */
  touched(t) {
    if (!t) return;
    const at = Date.now();
    this.at[t.key] = at; this._write(PREF_KEYS.at, this.at);
    if (this.folderDb) this.folderDb.putUser(t, this.record(t, at));
  }
  /** Just after opening a folder: compare each song's copy in the app and in the folder, and the newer one wins. Returns whether anything new was read in from the folder */
  syncFolder(tracks) {
    const db = this.folderDb;
    if (!db) return false;
    let changed = false;
    for (const t of tracks) {
      const u = db.user(t), local = this.at[t.key] || 0;
      if (u && Number(u.at) > local) {
        if (Number(u.bpm) > 0) this.bpm[t.key] = Math.round(Math.min(SONG_BPM_MAX, Math.max(SONG_BPM_MIN, Number(u.bpm))) * 100) / 100; else delete this.bpm[t.key];
        if (u.beat && typeof u.beat === "object" && !Array.isArray(u.beat)) this.beats[t.key] = u.beat; else delete this.beats[t.key];
        const p = sanitizePin(u.pin);
        if (p) this.pins[t.key] = p; else delete this.pins[t.key];
        const lp = sanitizeLoops(u.loops);
        if (lp.length) this.loops[t.key] = lp; else delete this.loops[t.key];
        this.at[t.key] = Number(u.at); changed = true;
      } else if (local > Number((u && u.at) || 0) || (this.has(t) && !u)) {
        // the app's copy is newer, or the folder has none. A reset counts too (nothing left here, but a newer time): the empty record replaces the folder's older settings
        const at = local || Date.now();                       // no recorded time: treat it as changed now
        if (!local) { this.at[t.key] = at; changed = true; }
        db.putUser(t, this.record(t, at));
      }
    }
    if (!changed) return false;
    this._write(PREF_KEYS.beat, this.beats); this._write(PREF_KEYS.bpm, this.bpm); this._write(PREF_KEYS.pin, this.pins); this._write(PREF_KEYS.loops, this.loops); this._write(PREF_KEYS.at, this.at);
    return true;
  }
}
