// new-songs.js — which songs are new: found in a folder that was opened before, and not played yet.
//
// For every folder the browser / app remembers which songs it has seen (known) and which of those are still unplayed since they turned up (fresh). A song not seen before is new:
// the list marks it (track.fresh) until it has been played. The first time a folder is opened everything in it is simply known: a whole library of marks would say nothing.
// Songs are recognised by their path within the folder, so a file whose tags were edited is still the same song; one that moved to another subfolder is recognised by file name + size.
// A song that disappears stays known: deleted and put back, it is not new.
//
// Stored next to the remembered folder (IndexedDB, see sources.js), by the folder's name. Songs that do not come from one folder (opened one by one) are not tracked.
import { metaGet, metaPut } from "./sources.js";
import { relKey } from "./folder-db.js";

const nameOf = (rel) => rel.slice(rel.lastIndexOf("/") + 1);
/** "Music/Album/song.mp3" → ["Music", "Album/song.mp3"]; a song without a folder → null */
const split = (path) => { const i = path.indexOf("/"); return i > 0 ? [path.slice(0, i), path.slice(i + 1)] : null; };
const strings = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === "string") : []);

export class NewSongs {
  /** @param {{ store?: { get(key: string): Promise<any>, put(key: string, value: any): Promise<any> } }} o store: IndexedDB by default (tests can substitute their own) */
  constructor({ store = { get: metaGet, put: metaPut } } = {}) {
    this.store = store;
    this._forget();
    this._run = 0;
  }
  _forget() { this.folder = null; this.known = new Set(); this.names = new Set(); this.fresh = new Set(); this.saved = []; }
  /** key = path within the folder | size */
  _learn(key) { this.known.add(key.slice(0, key.lastIndexOf("|"))); this.names.add(nameOf(key)); }
  /**
   * A folder was opened: mark its new songs (track.fresh). Returns how many were not there the last time (the ones still unplayed from before are marked too, but not counted).
   * Another folder opened meanwhile: this one is dropped, nothing is marked
   */
  async open(tracks) {
    const run = ++this._run, folder = tracks.length ? (split(tracks[0].path) || [null])[0] : null;
    this._forget();
    if (folder == null || tracks.some((t) => { const p = split(t.path); return !p || p[0] !== folder; })) return 0;
    const saved = await this.store.get(`songs:${folder}`);
    if (run !== this._run) return 0;
    this.folder = folder;
    this.saved = strings(saved && saved.known);
    for (const key of this.saved) this._learn(key);
    // nothing recognised: never opened before, or another folder that happens to have the same name
    if (!tracks.some((t) => this._isKnown(t))) {
      this.known.clear(); this.names.clear(); this.saved = [];
      this._keep(tracks); this._save();
      return 0;
    }
    for (const rel of strings(saved && saved.fresh)) this.fresh.add(rel);
    return this.add(tracks);
  }
  _isKnown(t) { const key = relKey(t.path, t.file && t.file.size); return this.known.has(split(t.path)[1]) || this.names.has(nameOf(key)); }
  _keep(tracks) { for (const t of tracks) { const key = relKey(t.path, t.file && t.file.size); this._learn(key); this.saved.push(key); } }
  /** these songs are in the open folder now: mark the new ones, and the ones already waiting to be played. Returns how many had not been seen before */
  add(tracks) {
    if (this.folder == null) return 0;
    const unseen = tracks.filter((t) => !this._isKnown(t)), others = tracks.filter((t) => !this.known.has(split(t.path)[1]));
    for (const t of unseen) this.fresh.add(split(t.path)[1]);
    this._keep(others);                                         // a moved song is learnt at its new place as well
    for (const t of tracks) t.fresh = this.fresh.has(split(t.path)[1]);
    if (others.length) this._save();
    return unseen.length;
  }
  /** the song was played: not new any more. Returns whether it was */
  played(t) {
    if (!t || !t.fresh) return false;
    t.fresh = false;
    const p = split(t.path);
    if (p && p[0] === this.folder && this.fresh.delete(p[1])) this._save();
    return true;
  }
  _save() { this.store.put(`songs:${this.folder}`, { known: [...this.saved], fresh: [...this.fresh] }); }
}
