// library.js — the library: read a whole folder (or several selected files), read tags and covers, measure BPM in the background, results cached in IndexedDB.
//
// Covers come only from inside the songs (ID3 / FLAC / M4A); without one it is null and the UI shows the default cover.
// Folder.jpg / cover.jpg from the same folder are not used: for loose songs (a downloads folder and the like) that image usually belongs to only one album.
//
// Two background queues:
//   tag queue       read title / artist / cover (file headers only), 3 at a time, fast
//   analysis queue  decode to 22050 Hz → measure BPM and loudness in a Worker. 1 Worker on phones, 2 on computers; one decode at a time (saves memory)
// The song playing and the next few are moved to the front of the analysis queue (prioritize). A song the player already decoded for playback can be analysed from that data
// (ensureAnalyzed with its channels), without decoding again.
// Cache key = path + size + modification time (cacheKey in core.js); a changed file is re-measured automatically.
// A folder chosen in the app also has a copy that travels with it (folderDb, see folder-db.js): what IndexedDB lacks is filled in from there, and new results are written there too.
import { readMeta, thumbnail } from "./tags.js";
import { NO_BEAT } from "./folder-db.js";
import { NewSongs } from "./new-songs.js";
import { cacheKey, decodeWhole, releaseBuffers, stereoOf } from "../core.js";
import { openChunked, canChunk } from "../audio/chunked.js";
import { openNativePcm, canNativePcm } from "../audio/native-pcm.js";
const META_PARALLEL = 3;                   // how many songs have their tags and cover read at a time (each reads up to 16 MB of tags and decodes a cover: more at once takes too much memory on a phone)
const LONG_ANALYZE_SEC = 600;              // very long MP3s (the paged kind) measure BPM on the first 10 minutes only: the whole decoded song does not fit in a phone's memory

const AUDIO = /\.(mp3|wav|flac|m4a|aac|ogg|oga|opus|aiff?|webm|caf|mp4)$/i;
const ANALYSIS_RATE = 22050;                // sample rate for analysis: beat detection goes down to 12 kHz internally
// failures that are about the file on this device (the text is also what the list shows, see i18n.js); these are stored, any other failure is tried again next time
const CANNOT_DECODE = "This format cannot be decoded", TOO_LARGE = "File too large to analyze";
const KEPT_FAILURES = [CANNOT_DECODE, TOO_LARGE];
const MAX_ANALYZE_BYTES = 150 << 20;        // files larger than this (mixes several hours long) are not analysed; a phone's memory cannot cope
// analysis cache version: bump it when the analysis method or stored fields change; everything stored is re-measured
const CACHE_VERSION = 1;
// tag / cover version: bump it when the reading rules change; only tags and covers are re-read, BPM is not re-measured
const META_VERSION = 1;

// ---------------------------------------------------------------- IndexedDB (if it fails, nothing is cached and everything still works)
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("no idb"));
    const req = indexedDB.open("prostretch", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("tracks");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}
async function idb(mode, fn) {
  try {
    const d = await db();
    return await new Promise((resolve, reject) => {
      const tx = d.transaction("tracks", mode), req = fn(tx.objectStore("tracks"));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = tx.onabort = () => reject(tx.error);       // a failed commit (storage full) only aborts: without this the caller would wait for ever
    });
  } catch { return undefined; }
}
/** read many songs at once (all requests in one transaction): waiting song by song, a folder of hundreds would make hundreds of round trips just to read the cache */
async function cacheGetMany(keys) {
  try {
    const d = await db();
    return await new Promise((resolve, reject) => {
      const tx = d.transaction("tracks", "readonly"), store = tx.objectStore("tracks"), out = new Array(keys.length);
      keys.forEach((k, i) => { const req = store.get(k); req.onsuccess = () => { out[i] = req.result; }; });
      tx.oncomplete = () => resolve(out);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } catch { return new Array(keys.length); }
}
const cachePut = (k, v) => idb("readwrite", (s) => s.put(v, k));
export const cacheClear = () => idb("readwrite", (s) => s.clear());

// ---------------------------------------------------------------- Worker pool
class Pool {
  constructor(size) { this.size = size; this.workers = []; this.jobs = []; this.waiting = new Map(); this.nextId = 1; }
  run(channels, sampleRate, priority = false, options = null) {
    return new Promise((resolve, reject) => {
      const job = { id: this.nextId++, channels, sampleRate, options, resolve, reject };
      priority ? this.jobs.unshift(job) : this.jobs.push(job);
      this._pump();
    });
  }
  _spawn() {
    const w = new Worker(new URL("./analysis-worker.js", import.meta.url), { type: "module" });
    const slot = { w, job: null };
    w.onmessage = (e) => {
      const { id, result, error } = e.data || {}, job = slot.job;
      slot.job = null;
      if (job && job.id === id) error ? job.reject(new Error(error)) : job.resolve(result);
      this._pump();
    };
    w.onerror = (e) => {                 // the Worker crashed: this job fails and a new Worker replaces it
      e.preventDefault && e.preventDefault();
      const job = slot.job; slot.job = null;
      w.terminate(); this.workers.splice(this.workers.indexOf(slot), 1);
      if (job) job.reject(new Error("Analysis thread crashed"));
      this._pump();
    };
    this.workers.push(slot);
    return slot;
  }
  _pump() {
    while (this.jobs.length) {
      const slot = this.workers.find((s) => !s.job) || (this.workers.length < this.size ? this._spawn() : null);
      if (!slot) return;
      const job = (slot.job = this.jobs.shift());
      slot.w.postMessage({ id: job.id, channels: job.channels, sampleRate: job.sampleRate, options: job.options }, job.channels.map((c) => c.buffer));
      job.channels = null;
    }
  }
  get busy() { return this.workers.filter((s) => s.job).length + this.jobs.length; }
}

const NATIVE_WHOLE_SEC = 900, NATIVE_STEP_SEC = 60;
/**
 * In the app (iOS): read with the system decoder section by section at the analysis sample rate (see native-pcm.js).
 * The web page's decodeAudioData can only decode whole songs: a 7½-minute song first becomes float at the original rate (170 MB), then a 22 kHz copy;
 * with hundreds of songs of a folder queued like that, memory stays high and the song playing stutters too. The native side decodes only a minute at a time, straight to 22 kHz.
 * Longer than NATIVE_WHOLE_SEC (mixes): read only the first LONG_ANALYZE_SEC seconds (long MP3s likewise).
 * @returns {{ channels, sampleRate, fullDuration }} or null (the system cannot decode it: the caller falls back to whole-song decoding)
 */
export async function nativeAnalysisData(file) {
  const src = await openNativePcm(file, ANALYSIS_RATE, 1 << 19).catch(() => null);
  if (!src) return null;
  try {
    const rate = src.sampleRate, cut = src.duration > NATIVE_WHOLE_SEC;
    const want = cut ? Math.min(src.length, Math.round(LONG_ANALYZE_SEC * rate)) : src.length;
    const L = new Float32Array(want), R = new Float32Array(want), step = Math.round(NATIVE_STEP_SEC * rate);
    for (let a = 0; a < want; a += step) {
      const [l, r] = await src.readOut(a, Math.min(step, want - a));
      L.set(l.subarray(0, Math.min(l.length, want - a)), a); R.set(r.subarray(0, Math.min(r.length, want - a)), a);
      releaseBuffers([l]);                               // this section has been copied in: free the memory just read right away (not waiting for garbage collection)
    }
    return { channels: [L, R], sampleRate: rate, fullDuration: cut ? src.duration : 0 };
  } catch { return null; }
  finally { src.close(); }
}

/** decode to the given sample rate (OfflineAudioContext needs no sound card and no prior user tap); old Safari without low sample rates falls back to 44100 */
export async function decodeFile(file, sampleRate) {
  const Ctx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  let ctx;
  try { ctx = new Ctx(2, 1, sampleRate); } catch { ctx = new Ctx(2, 1, 44100); }
  return decodeWhole(ctx, file);
}

/** downsample (block average) to an integer fraction no lower than ANALYSIS_RATE, copied out for analysis */
function decimate(channels, sampleRate) {
  const D = Math.max(1, Math.floor(sampleRate / ANALYSIS_RATE)), n = Math.floor(channels[0].length / D);
  const out = channels.map((ch) => {
    const o = new Float32Array(n);
    for (let i = 0, j = 0; i < n; i++) { let s = 0; for (let k = 0; k < D; k++) s += ch[j++]; o[i] = s / D; }
    return o;
  });
  return { channels: out, sampleRate: sampleRate / D };
}

/** a song as the player knows it, before anything has been read from the file */
function newTrack(file, id) {
  const path = file.webkitRelativePath || file.name;
  return { id, file, key: cacheKey(file), path, dir: dirOf(path), title: file.name.replace(/\.[^.]+$/, ""), artist: "", thumb: null, tagBpm: null,
           detectedBpm: null, bpm: null, anchor: null, beatsPerBar: 4, barOffset: null, halfShift: false, beats: null, energy: null, lufs: null, duration: null, status: "new", meta: false, error: "", fresh: false };
}
/** the songs among these files */
const songsOf = (files) => [...files].filter((f) => AUDIO.test(f.name) && !f.name.startsWith("._"));
const byPath = (a, b) => a.localeCompare(b, undefined, { numeric: true });
/**
 * Songs opened only to be processed (exported, separated): the same kind of object as a song in the list, but outside it. The list, the queue and what is playing stay as they are.
 * Title, artist and cover are read from the file; nothing is analysed or stored. Files that are not audio are left out
 */
export async function standaloneTracks(fileList) {
  const files = songsOf(fileList);
  const out = files.map((file) => newTrack(file, -1));
  let next = 0;
  const reader = async () => {                              // a few at a time, like the library's own tag queue
    while (next < out.length) {
      const t = out[next++];
      try { const m = await readMeta(t.file); Object.assign(t, { title: m.title || t.title, artist: m.artist || "", thumb: m.cover ? await thumbnail(m.cover) : null, meta: true }); } catch { /* unreadable tags: the file name is the title */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(META_PARALLEL, out.length) }, reader));
  return out;
}

export class Library {
  /** analysis options (halfBeat = half-beat fix, octave = double-tempo fix). After changing them call reanalyze(): cached results measured with the previous options are no longer used */
  setOptions(o) { this.options = { ...this.options, ...o }; }
  /** a tag for the current set of options: every cached song records which options it was measured with */
  get sig() { return (this.options.halfBeat ? "h" : "") + (this.options.octave ? "o" : ""); }
  constructor({ workers = 1 } = {}) {
    this.options = { halfBeat: false, octave: true };
    this.pool = new Pool(workers);
    this.tracks = [];
    this.onchange = null;          // (track | null, diff): one song changed / the whole list changed (diff: only when it was brought up to date, see refresh). One slot, for the list itself; anyone else listens with onChange()
    this._listeners = [];
    this._metaQueue = []; this._metaActive = 0;
    this._queue = []; this._decoding = false;
    this._pending = new Map();     // song (track object) → its analysis Promise. Not keyed by index: indices repeat after a new batch of songs, and a new song would wait on an old song's promise
    this._gen = 0;
    this.folderDb = null;          // the folder chosen in the app: the library file that travels with it (see folder-db.js); set from outside before a new batch
    this.newSongs = new NewSongs();      // which songs turned up since the folder was last opened and have not been played (track.fresh)
  }

  /** a new batch of files (a folder or a multi-selection): keep the audio files, sort by path, use the cache first, queue whatever is not cached. Returns how many songs are new since this folder was last opened */
  async setFiles(fileList) {
    const gen = ++this._gen;
    const files = songsOf(fileList);
    files.sort((a, b) => byPath(a.webkitRelativePath || a.name, b.webkitRelativePath || b.name));
    this._queue = []; this._metaQueue = [];
    this.tracks = files.map((file, i) => newTrack(file, i));
    this._changed(null);
    if (this.folderDb) this.folderDb.attach(this.tracks);
    const [cached, found] = await Promise.all([cacheGetMany(this.tracks.map((t) => t.key)), this.newSongs.open(this.tracks)]);
    if (gen !== this._gen) return 0;          // another batch arrived meanwhile
    this._restore(this.tracks, cached);
    this._changed(null);
    this._pumpMeta();
    this._pump();
    return found;
  }

  /**
   * The same folder was read again: take in what changed. Songs that are still there stay the same objects (what is known about them, and the one playing, carry on); a file whose content changed is a song read afresh.
   * partial: the folder could not be read completely, so songs missing from it stay. keep(t): this song stays as it is even if its file is gone or changed (the one playing).
   * prepare(added): called once the added songs are in place, before anyone is told.
   * Returns null when nothing changed (nor when there is no song at all: a drive that is not connected should not empty the list), otherwise { added, gone, before (the previous list), found (how many of the added are new) }, which is also what the listeners get
   */
  async refresh(fileList, { partial = false, keep = () => false, prepare = null } = {}) {
    const gen = this._gen, files = songsOf(fileList);
    if (!files.length) return null;
    const keys = new Set(this.tracks.map((t) => t.key)), unknown = files.filter((f) => !keys.has(cacheKey(f))).map((f) => newTrack(f, -1));
    const cached = await cacheGetMany(unknown.map((t) => t.key));
    if (gen !== this._gen) return null;
    // from here on nothing waits, so the list cannot change halfway
    const before = this.tracks, now = new Map(files.map((f) => [f.webkitRelativePath || f.name, cacheKey(f)])), stays = (t) => now.get(t.path) === t.key || keep(t) || (partial && !now.has(t.path));
    const next = before.filter(stays), held = new Set(next.map((t) => t.path));
    const added = unknown.filter((t) => !held.has(t.path)), gone = before.filter((t) => !stays(t));
    if (!added.length && !gone.length) return null;
    next.push(...added); next.sort((a, b) => byPath(a.path, b.path));
    next.forEach((t, i) => { t.id = i; });
    this.tracks = next;
    const here = new Set(next);
    this._queue = this._queue.filter((t) => here.has(t) || t._waiters); this._metaQueue = this._metaQueue.filter((t) => here.has(t));
    // (a song kept although its file is gone takes no entry: if the file was moved, its entry goes on with the song at the new place)
    if (this.folderDb) this.folderDb.attach(next.filter((t) => partial || now.has(t.path)));
    const found = this.newSongs.add(added);
    this._restore(added, added.map((t) => cached[unknown.indexOf(t)]));
    if (prepare) prepare(added);
    const diff = { added, gone, before, found };
    this._changed(null, diff);
    this._pumpMeta();
    this._pump();
    return diff;
  }

  /** fill these songs in from what is stored (cached[i] = the cache entry of tracks[i], and the folder's library file); whatever is missing is queued */
  _restore(tracks, cached) {
    const db = this.folderDb;
    for (const [i, t] of tracks.entries()) {
      const c = cached[i];
      if (c && c.v === CACHE_VERSION) {
        if (c.meta && c.metaV === META_VERSION) { Object.assign(t, { title: c.title, artist: c.artist, thumb: c.thumb, tagBpm: c.tagBpm ?? null }); t.meta = true; }
        if (this._usable(c)) this._apply(t, c);
      }
      const a = db ? db.analysis(t) : null;
      if (t.status === "new" && a && a.v === CACHE_VERSION && this._usable(a)) { this._apply(t, a); this._save(t); }     // not in the app but in the folder: use it and store it in the app too
      else if (db && t.status === "done" && !(a && a.v === CACHE_VERSION && this._usable(a) && a.bpm === t.detectedBpm)) db.putAnalysis(t, this._record(t));   // not in the folder (or older there): fill it in
      if (!t.meta) this._metaQueue.push(t);
      if (t.status === "new") { t.status = "queued"; this._queue.push(t); }
    }
  }

  /** whether a stored analysis result (from IndexedDB or the folder) is still usable: finished, and measured with the current options */
  _usable(c) {
    return (c.status === "done" || c.status === "failed") && (c.sig || "") === this.sig;
  }
  /**
   * Whether this song's outcome is worth storing: a result always; a failure only when it is about the file on this device (a format the device cannot decode, a file too large).
   * A failure of the moment (the analysis thread crashed, memory ran out) is not stored, so the song is tried again the next time it is opened.
   */
  _kept(t) { return t.status === "done" || (t.status === "failed" && KEPT_FAILURES.includes(t.error)); }
  _apply(t, c) {
    Object.assign(t, { sig: c.sig || "", detectedBpm: c.bpm ?? null, bpm: c.bpm, anchor: c.anchor ?? null, beatsPerBar: c.beatsPerBar || 4, barOffset: c.barOffset ?? null, halfShift: !!c.halfShift, beats: c.beats || null, energy: c.energy ?? null, lufs: c.lufs, duration: c.duration, status: c.status, error: c.error || "" });
  }
  /** the analysis-result part (the IndexedDB entry without tags and cover; this is what the folder stores) */
  _record(t) {
    return { v: CACHE_VERSION, sig: t.sig || "", status: this._kept(t) ? t.status : "new", bpm: t.detectedBpm !== undefined ? t.detectedBpm : t.bpm, anchor: t.anchor, beatsPerBar: t.beatsPerBar, barOffset: t.barOffset, halfShift: !!t.halfShift, beats: t.beats || null, energy: t.energy ?? null, lufs: t.lufs, duration: t.duration, error: t.error };
  }

  /** re-measure everything (after the cache was cleared): results cleared and requeued; songs being measured right now are written in as usual when done */
  reanalyze() {
    this._queue = [];
    for (const t of this.tracks) {
      if (t.status === "analyzing") continue;
      Object.assign(t, { detectedBpm: null, bpm: null, anchor: null, beatsPerBar: 4, barOffset: null, halfShift: false, beats: null, energy: null, lufs: null, status: "queued", error: "" });
      if (this.folderDb) this.folderDb.putAnalysis(t, null);      // the folder's copy goes too, or it would bring the old result back if the app closed before this song is measured again
      this._queue.push(t);
    }
    this._changed(null);
    this._pump();
  }

  /** move these songs to the front of the analysis queue (in the given order) */
  prioritize(tracks) {
    const want = tracks.filter((t) => t && t.status === "queued");
    if (!want.length) return;
    this._queue = [...want, ...this._queue.filter((t) => !want.includes(t))];
  }

  /** wait for this song's analysis (returns at once if there is already a result). channels / sampleRate: data the player has already decoded, used directly if present */
  ensureAnalyzed(track, channels = null, sampleRate = 0) {
    if (track.status === "done" || track.status === "failed") return Promise.resolve(track);
    if (this._pending.has(track)) return this._pending.get(track);
    if (channels) {
      this._queue = this._queue.filter((t) => t !== track);
      const d = decimate(channels, sampleRate);
      return this._analyze(track, () => Promise.resolve(d), true).finally(() => this._pump());      // the queue may have stopped at "all threads busy" while this one ran: start it again
    }
    this.prioritize([track]);
    if (!this._queue.includes(track)) { track.status = "queued"; this._queue.unshift(track); }
    this._pump();
    return new Promise((resolve) => { const check = () => (track.status === "done" || track.status === "failed" ? resolve(track) : (track._waiters ||= []).push(check)); check(); });
  }

  /**
   * First a rough measurement on a section (used when a long mix starts playing with only its start decoded): the result is not cached and does not change the song's state; the whole-song measurement overrides it as usual.
   * channels / sampleRate: the section the player decoded
   */
  quickAnalyze(channels, sampleRate) {
    const d = decimate(channels, sampleRate);
    return this.pool.run(d.channels, d.sampleRate, true, { ...this.options }).finally(() => this._pump());
  }

  get stats() {
    const n = this.tracks.length, done = this.tracks.filter((t) => t.status === "done").length, failed = this.tracks.filter((t) => t.status === "failed").length;
    return { total: n, done, failed, left: n - done - failed };
  }

  // ---- tags
  _pumpMeta() {
    while (this._metaActive < META_PARALLEL && this._metaQueue.length) {
      const t = this._metaQueue.shift();
      this._metaActive++;
      this._readMeta(t).catch(() => {}).finally(() => { this._metaActive--; this._pumpMeta(); });      // also after a folder switch: the new folder's tags wait for these slots
    }
  }
  async _readMeta(t) {
    const m = await readMeta(t.file);
    let thumb = m.cover ? await thumbnail(m.cover) : null;
    Object.assign(t, { title: m.title, artist: m.artist, thumb, tagBpm: m.bpm ?? null, meta: true });
    await this._save(t);
    this._changed(t);
  }
  /** the large cover of the song playing (for the lock screen / notification): Blob or null (no embedded cover: the UI uses the default cover) */
  async coverOf(t) {
    try { const m = await readMeta(t.file); return m.cover || null; } catch { return null; }
  }

  // ---- analysis
  _pump() {
    if (this._decoding) return;
    const t = this._queue.find((x) => x.status === "queued");
    if (!t) return;
    // one decode at a time; do not decode while all Workers are busy (decoded data waiting in memory takes too much space)
    if (this.pool.busy >= this.pool.size) return;
    this._queue.splice(this._queue.indexOf(t), 1);
    if (t.file.size > MAX_ANALYZE_BYTES && !canChunk(t.file) && !canNativePcm(t.file)) { this._finish(t, null, TOO_LARGE); this._pump(); return; }
    this._decoding = true;
    const gen = this._gen;
    this._analyze(t, async () => {
      try {
        if (canNativePcm(t.file)) {
          const d = await nativeAnalysisData(t.file);
          if (d) { if (d.fullDuration) t._fullDuration = d.fullDuration; return { channels: d.channels, sampleRate: d.sampleRate }; }
        }
        if (canChunk(t.file)) {
          const src = await openChunked(t.file, ANALYSIS_RATE);
          if (src) { const r = await src.read(0, Math.min(LONG_ANALYZE_SEC, src.duration)); t._fullDuration = src.duration; return decimate(r.channels, r.sampleRate); }
        }
        // neither way could read it section by section: decode it whole, unless it is too large for that
        if (t.file.size > MAX_ANALYZE_BYTES) throw new Error(TOO_LARGE);
        const buf = await decodeFile(t.file, ANALYSIS_RATE);
        return { channels: stereoOf(buf).map((c) => new Float32Array(c)), sampleRate: buf.sampleRate };      // surround folded down as for playback, so the loudness measured is that of what is played
      }
      finally { this._decoding = false; setTimeout(() => this._pump(), 0); }
    }, false).finally(() => this._pump());
    // Both places above keep scheduling whether or not "a new batch of songs" arrived: on a switch, the previous batch still occupies the analysis threads, and once they finish someone has to start the new batch;
    // if it only continued "within the same batch", the queue would stay stuck at "queued" after switching folders / reloading.
  }
  _analyze(t, getData, priority) {
    t.status = "analyzing";
    this._changed(t);
    const p = (async () => {
      try {
        const d = await getData();
        const sig = this.sig;
        const r = await this.pool.run(d.channels, d.sampleRate, priority, { ...this.options });
        if (sig !== this.sig) {                            // the options changed mid-measurement: discard this result and measure again
          this._pending.delete(t);
          if (this.tracks[t.id] !== t) return t;           // only if it is still this batch (not after a folder switch)
          // at the front of the queue (it is usually the song playing); whoever waits for this song gets the new measurement, not a song still "queued"
          t.status = "queued"; this._changed(t);
          return this.ensureAnalyzed(t);
        }
        t.sig = sig;
        this._finish(t, r, r.bpm ? "" : NO_BEAT);
      } catch (err) {
        this._finish(t, null, /decod|Decod|EncodingError/.test(String(err)) ? CANNOT_DECODE : String((err && err.message) || err));
      }
      this._pending.delete(t);
      return t;
    })();
    this._pending.set(t, p);
    return p;
  }
  _finish(t, r, error) {
    if (r && t._fullDuration) r = { ...r, duration: Math.round(t._fullDuration * 10) / 10 };     // only the start was measured: duration from the whole song
    if (r) Object.assign(t, { detectedBpm: r.bpm ?? null, bpm: r.bpm, anchor: r.anchor ?? null, beatsPerBar: r.beatsPerBar || 4, barOffset: r.barOffset ?? null, halfShift: !!r.halfShift, beats: r.beats || null, energy: r.energy ?? null, lufs: r.lufs, duration: r.duration });
    t.status = r ? "done" : "failed";
    t.error = error || "";
    this._save(t);
    // the folder's file travels to other devices with the folder: only results go in. A failure may be this device's alone (its decoder, its memory)
    if (r && this.folderDb && this.tracks[t.id] === t) this.folderDb.putAnalysis(t, this._record(t));
    this._changed(t);
    const w = t._waiters; t._waiters = null;
    if (w) for (const f of w) f();
  }
  _save(t) {
    return cachePut(t.key, { ...this._record(t), metaV: META_VERSION, meta: t.meta, title: t.title, artist: t.artist, thumb: t.thumb, tagBpm: t.tagBpm ?? null });
  }
  /**
   * Tell the UI that this song changed (t = null: the whole list changed). Songs of a previous batch are not reported: when switching folders, a few songs of the previous batch still having tags read or being analysed
   * finish a while later, and their ids (id = position in the list) repeat those of the new batch; reporting them anyway would make the UI find a row of the new list by that id
   * and write the old song's title, cover and BPM onto it (while tapping it plays the new song). Results are still cached as usual (useful the next time that folder is opened)
   */
  _changed(t, diff = null) {
    if (t && this.tracks[t.id] !== t) return;
    for (const fn of [this.onchange, ...this._listeners]) if (fn) try { fn(t, diff); } catch (e) { console.error(e); }      // one listener failing does not keep the others from hearing
  }
  /** listen for changes: fn(track | null), as onchange gets them. Any number may listen; returns a function that stops this one */
  onChange(fn) {
    this._listeners.push(fn);
    return () => { const i = this._listeners.indexOf(fn); if (i >= 0) this._listeners.splice(i, 1); };
  }
}

const dirOf = (p) => { const i = p.lastIndexOf("/"); return i < 0 ? "" : p.slice(0, i); };
