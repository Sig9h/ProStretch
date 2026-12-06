// stems.js — the stem-separation "store": where models come from (model sources), which models are installed, which songs have been separated, and where the separated audio is kept. The UI is in stems-ui.js.
//
// A model source = the URL of a JSON file (anyone can host one, like a software repository). Format:
//   { "format": "prostretch-models", "version": 1, "name": "source name",
//     "models": [ { "id": "scnet-tran",            // unique name (letters, digits, . _ -)
//                   "name": "SCNet-Tran", "version": "1",
//                   "family": "scnet",             // "scnet", or "spec" (with "layout": "center" | "demucs", optional "window", "normalized",
//                                                  //   "wave": true = the model has a waveform branch, "residual": "instrumental" = one extra stem "original minus the sources"; see separate-core.js)
//                   "stems": ["drums", "bass", "other", "vocals"],   // the stems the model outputs, in this order; the name "vocals" has a special use (formant on vocals only)
//                   "sampleRate": 44100, "chunk": 132300, "nfft": 4096, "hop": 1024,
//                   "url": "scnet-tran.onnx",      // may be a relative URL (relative to this JSON)
//                   "size": 47500000, "sha256": "…",                 // checked after download; sha256 is optional (only the size is checked without it)
//                   "license": "MIT", "licenseUrl": "…", "author": "…", "trainedOn": "MUSDB18-HQ", "note": "…",   // license, author, trainedOn and note are shown on the Models page; licenseUrl is read (https only) but not shown
//                   "source": "…" } ] }        // where the weights come from (repository, release, checkpoint): for people reading the JSON; the player ignores it
// Only https URLs are accepted (except localhost during development, and same-origin files shipped with the software). A model file is only data (weights + computation graph); the runtime ships with the software.
//
// Stored in the IndexedDB "prostretch-stems":
//   models   key = model id            value = { meta, bytes: ArrayBuffer, at }  (+ parts, size: stored in pieces, bytes empty; + nativeBytes: only the native side holds the files, bytes empty)
//   info     key = the song's cacheKey   value = { model, stems: [names…], full, sampleRate, length, block, blocks, sec, at, scale }
//                                        full: every stem the model outputs was stored; sec: how long the separation took
//                                        scale: what the stored numbers are multiplied by to get the original sound (the headroom left when storing, STEM_HEADROOM)
//   parts    key = [model id, piece number]    value = ArrayBuffer (a large model is stored in pieces; a browser record holds at most a hundred-odd MB)
//   pcm      key = [the song's cacheKey, block number]  value = Int16Array ([stem][channel] one after another, block samples each; the last block may be short)
// Audio is stored as 16 bits (four stems of a 4-minute song are about 170 MB).

import { decodeWhole, stereoOf } from "../core.js";
import { STEM_HEADROOM } from "./separate-core.js";
import { isNative, platform, callNative } from "../platform/native.js";

/** In the apps a model can run on the native side (a native plugin), much faster than in the web page: with the system's Core ML on iOS (app/ios/…/ProStretchStems.swift),
 *  with ONNX Runtime on Android (app/android/…/ProStretchStems.java). On iOS the source entry must then include an Apple-format copy:
 *  "coreml": { "files": [{ "path": "relative path inside the .mlpackage", "url", "size", "sha256" }] }; Android runs the .onnx itself */
const nativeStems = () => isNative() && (platform() === "ios" || platform() === "android");
/** whether this song is separated on the native side with this model: the model is installed there, and the native side can open the song itself (it has a uri) */
export const nativeFor = (meta, file) => !!(meta && meta.native && nativeStems() && file && typeof file.uri === "string");
/** a model installed for the native side only (no bytes on this side) and a song the native side cannot open (no uri: opened singly in the page or dropped in): this model cannot separate it */
export const nativeOnlyFor = (meta, file) => !!(meta && meta.native && nativeStems() && !nativeFor(meta, file));
/** which files this model needs on this device's native side: iOS = the Apple-format copy (without one, the native path is not used); Android = the .onnx itself (ONNX Runtime, see app/android/…/ProStretchStems.java) */
export const nativeFiles = (meta) => (!nativeStems() ? null : platform() === "ios" ? (meta.coreml ? meta.coreml.files : null) : meta.url ? [{ path: "model.onnx", url: meta.url, size: meta.size, sha256: meta.sha256 }] : null);

export const MODEL_FORMAT = "prostretch-models";
export const STEM_NAMES = { vocals: "Vocals", drums: "Drums", bass: "Bass", other: "Other", piano: "Piano", guitar: "Guitar", instrumental: "Instrumental" };
const FAMILIES = new Set(["scnet", "spec"]);
const LAYOUTS = new Set(["scnet", "center", "demucs"]);
const DB = "prostretch-stems";

// accepted URLs: https; local http during development; same origin as the page (files shipped with the software)
const okUrl = (u) => u.protocol === "https:" || (u.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)) || (typeof location !== "undefined" && u.origin === location.origin && u.origin !== "null");

/** a model source's JSON → { name, models }; malformed entries are dropped, a malformed source throws */
export function parseCatalog(text, baseUrl) {
  const d = typeof text === "string" ? JSON.parse(text) : text;
  if (!d || d.format !== MODEL_FORMAT || !Array.isArray(d.models)) throw new Error("not a model source");
  const models = [];
  for (const m of d.models) {
    try {
      if (!m || typeof m.id !== "string" || !/^[\w.-]{1,64}$/.test(m.id) || !FAMILIES.has(m.family)) continue;
      if (!Array.isArray(m.stems) || !m.stems.length || m.stems.length > 8 || m.stems.some((s) => typeof s !== "string" || !/^[\w-]{1,24}$/.test(s))) continue;
      const url = new URL(String(m.url), baseUrl);
      if (!okUrl(url)) continue;
      const int = (v, lo, hi, dflt) => (Number.isInteger(v) && v >= lo && v <= hi ? v : dflt);
      const nfft = int(m.nfft, 256, 16384, 4096), hop = int(m.hop, 64, nfft, 1024), chunk = int(m.chunk, nfft, 44100 * 30, 0);
      if (!chunk || hop > nfft || (nfft & (nfft - 1)) !== 0) continue;      // hop > nfft: a missing hop (taken as 1024) with a small nfft; frames would leave gaps, and the native side refuses it too
      const str = (v, n = 200) => (typeof v === "string" ? v.slice(0, n) : "");
      let licenseUrl = ""; try { const lu = new URL(String(m.licenseUrl), baseUrl); if (lu.protocol === "https:") licenseUrl = lu.href; } catch { /* absent is fine */ }
      // the Apple-format copy (optional): an .mlpackage is a folder, so every file inside is listed
      let coreml = null;
      if (m.coreml && Array.isArray(m.coreml.files) && m.coreml.files.length && m.coreml.files.length <= 16) {
        const files = m.coreml.files.map((f) => {
          if (!f || typeof f.path !== "string" || !/^[\w.\- /]{1,200}$/.test(f.path) || f.path.startsWith("/") || f.path.split("/").includes("..")) return null;
          let u; try { u = new URL(String(f.url), baseUrl); } catch { return null; }
          return okUrl(u) ? { path: f.path, url: u.href, size: int(f.size, 1, 2 ** 31, 0), sha256: /^[0-9a-f]{64}$/i.test(f.sha256 || "") ? f.sha256.toLowerCase() : "" } : null;
        });
        if (files.every(Boolean)) coreml = { files };
      }
      // the "spec" family must state how the STFT is done (see separate-core.js); "scnet" is shorthand for the scnet layout
      const layout = m.family === "scnet" ? "scnet" : m.layout;
      if (!LAYOUTS.has(layout) || (layout === "center" && chunk % hop)) continue;
      const residual = typeof m.residual === "string" && /^[\w-]{1,24}$/.test(m.residual) && !m.stems.includes(m.residual) ? m.residual : "";
      models.push({ coreml, layout, window: m.window === "rect" || m.window === "hann" ? m.window : undefined, normalized: typeof m.normalized === "boolean" ? m.normalized : undefined,
        wave: m.wave === true, residual, id: m.id, name: str(m.name, 60) || m.id, version: str(String(m.version ?? ""), 20), family: m.family, stems: m.stems.slice(),
        sampleRate: int(m.sampleRate, 8000, 96000, 44100), chunk, nfft, hop, url: url.href, size: int(m.size, 1, 2 ** 31, 0),
        sha256: /^[0-9a-f]{64}$/i.test(m.sha256 || "") ? m.sha256.toLowerCase() : "", license: str(m.license, 40), licenseUrl, author: str(m.author, 80), trainedOn: str(m.trainedOn, 80), note: str(m.note, 300) });
    } catch { /* entry not recognised */ }
  }
  return { name: typeof d.name === "string" ? d.name.slice(0, 60) : "", models };
}

/** the stored 16-bit numbers times this = the sound (−1..1): info.scale undoes the headroom left when storing */
export const stemUnit = (inf) => inf.scale / 32768;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export class Stems {
  constructor() { this.job = null; this._db = null; this.onchange = null; this.rest = 0; }

  /** Slow down: after each section, pause for "the time this section took × factor" (0 = full speed). Used by batch separation's "power saving"; takes effect at once for the song in progress */
  setRest(factor) {
    this.rest = Math.max(0, +factor || 0);
    try { this.job?.worker?.postMessage({ type: "rest", factor: this.rest }); } catch { /* the thread is gone */ }
    if (this.job && this.job.native) callNative("ProStretchFolder", "stemsRest", { factor: this.rest }).catch(() => {});
  }

  db() {
    return this._db || (this._db = new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") return reject(new Error("no idb"));
      const open = (again) => {
        const r = indexedDB.open(DB, 1);
        r.onupgradeneeded = () => { const d = r.result; for (const n of ["models", "info", "pcm", "parts"]) if (!d.objectStoreNames.contains(n)) d.createObjectStore(n); };
        r.onsuccess = () => resolve(r.result);
        // a store this build cannot read (written by a newer one): start it over once; models can be installed and songs separated again
        r.onerror = () => { if (again && r.error && r.error.name === "VersionError") { const del = indexedDB.deleteDatabase(DB); del.onsuccess = del.onerror = del.onblocked = () => open(false); } else reject(r.error); };
      };
      open(true);
    }));
  }
  async _tx(names, mode, fn) {
    const d = await this.db(), tx = d.transaction(names, mode), out = fn(...[].concat(names).map((n) => tx.objectStore(n)));
    return new Promise((res, rej) => { tx.oncomplete = () => res(out); tx.onerror = tx.onabort = () => rej(tx.error); });
  }
  _changed() { try { this.onchange?.(); } catch { /* UI errors do not affect this side */ } }

  // ---- model sources
  async fetchSource(url) {
    const u = new URL(url, document.baseURI);
    if (!okUrl(u)) throw new Error("https only");
    const r = await fetch(u.href, { cache: "no-cache", credentials: "omit" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return { url: u.href, ...parseCatalog(await r.text(), u.href) };
  }

  // ---- models
  /** installed models (without bytes): [{ ...meta, bytes: size, at }] */
  async models() {
    const out = [];
    await this._tx("models", "readonly", (st) => { st.openCursor().onsuccess = (e) => { const c = e.target.result; if (c) { out.push({ ...c.value.meta, bytes: c.value.nativeBytes || c.value.size || c.value.bytes.byteLength, at: c.value.at }); c.continue(); } }; });
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
  /** a model's record { meta, bytes }. Models stored in pieces (parts > 0) are joined back into one block here */
  async modelBytes(id) {
    const got = await (await this._tx("models", "readonly", (st) => req(st.get(id))));
    if (!got) return null;
    if (!got.parts) return got;
    const whole = new Uint8Array(got.size), d = await this.db();
    for (let i = 0, o = 0; i < got.parts; i++) { const part = await req(d.transaction("parts", "readonly").objectStore("parts").get([id, i])); if (!part) return null; whole.set(new Uint8Array(part), o); o += part.byteLength; }
    return { ...got, bytes: whole.buffer };
  }
  /** ids of the models the native side really holds (null = no native side, or it cannot say) */
  async nativeIds() { if (!nativeStems()) return null; try { return new Set((await callNative("ProStretchFolder", "stemsModels")).ids || []); } catch { return null; } }
  /** download and install. onProgress(downloaded, total). Not installed if size or sha256 do not match */
  async install(meta, { onProgress, signal } = {}) {
    if (nativeFiles(meta)) return this.installNative(meta, { onProgress, signal });
    const r = await fetch(meta.url, { signal, credentials: "omit" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const total = meta.size || +r.headers.get("content-length") || 0, parts = [];
    let got = 0;
    if (r.body && r.body.getReader) {
      for (const rd = r.body.getReader(); ;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; onProgress?.(got, total); if (total && got > total * 1.01 + 1024) { try { rd.cancel(); } catch { /* failing to cancel does not matter */ } throw new Error("size mismatch"); } }
    } else { const b = new Uint8Array(await r.arrayBuffer()); parts.push(b); got = b.length; }
    const bytes = new Uint8Array(got); let o = 0; for (const p of parts) { bytes.set(p, o); o += p.length; }
    await this.addModel(meta, bytes.buffer);
  }
  /** install a model file already at hand (just downloaded, or chosen by the user). Size and sha256 are checked */
  async addModel(meta, buffer) {
    if (meta.size && buffer.byteLength !== meta.size) throw new Error("size mismatch");
    if (meta.sha256) { const h = hex(await crypto.subtle.digest("SHA-256", buffer)); if (h !== meta.sha256) throw new Error("checksum mismatch"); }
    await this._dropParts(meta.id);
    const PART = 48 << 20, d = await this.db();
    if (buffer.byteLength <= PART) await this._tx("models", "readwrite", (st) => st.put({ meta, bytes: buffer, at: Date.now() }, meta.id));
    else {
      const parts = Math.ceil(buffer.byteLength / PART);
      for (let i = 0; i < parts; i++) await req(d.transaction("parts", "readwrite").objectStore("parts").put(buffer.slice(i * PART, Math.min(buffer.byteLength, (i + 1) * PART)), [meta.id, i]));
      await this._tx("models", "readwrite", (st) => st.put({ meta, bytes: new ArrayBuffer(0), parts, size: buffer.byteLength, at: Date.now() }, meta.id));
    }
    this._changed();
  }
  async _dropParts(id) { await this._tx("parts", "readwrite", (st) => st.delete(IDBKeyRange.bound([id, 0], [id, Infinity]))); }
  /** in the apps: let the native side download and check the files (on iOS it also compiles them for Core ML). This side only records "installed" (no bytes stored) */
  async installNative(meta, { onProgress, signal } = {}) {
    const files = nativeFiles(meta), total = files.reduce((a, f) => a + f.size, 0);
    const aborted = () => new DOMException("install cancelled", "AbortError");
    if (signal?.aborted) throw aborted();
    const stop = () => { callNative("ProStretchFolder", "stemsInstallCancel", { id: meta.id }).catch(() => { /* it could not be told: the install runs to its end and the result is dropped below */ }); };
    signal?.addEventListener("abort", stop, { once: true });
    let going = true;
    const watch = (async () => { while (going) { try { const s = await callNative("ProStretchFolder", "stemsInstallState", { id: meta.id }); if (s.total) onProgress?.(s.got, s.total); } catch { /* if it cannot be asked, never mind */ } await new Promise((r) => setTimeout(r, 300)); } })();
    try { await callNative("ProStretchFolder", "stemsInstall", { id: meta.id, files }); }
    catch (err) { throw signal?.aborted || (err && err.code === "CANCELLED") ? aborted() : err; }
    finally { going = false; signal?.removeEventListener("abort", stop); await watch; }
    if (signal?.aborted) { try { await callNative("ProStretchFolder", "stemsRemoveModel", { id: meta.id }); } catch { /* left on disk: a later install overwrites it */ } throw aborted(); }
    await this._tx("models", "readwrite", (st) => st.put({ meta: { ...meta, native: true }, bytes: new ArrayBuffer(0), nativeBytes: total, at: Date.now() }, meta.id));
    this._changed();
  }
  async removeModel(id) {
    const rec = await (await this._tx("models", "readonly", (st) => req(st.get(id))));
    if (rec && rec.meta.native && nativeStems()) { try { await callNative("ProStretchFolder", "stemsRemoveModel", { id }); } catch { /* the native copy cannot be deleted: delete this side's record anyway */ } }
    await this._tx("models", "readwrite", (st) => st.delete(id)); await this._dropParts(id); this._changed();
  }
  /** the native path (Core ML on iOS, ONNX Runtime on Android): native decoding and computation, finished blocks written as temp files; this side polls, fetches them and stores them in the library */
  async _separateNative(job, key, meta, file, onProgress, pick = (x) => x) {
    await this.remove(key);
    const d = await this.db(), cap = self.Capacitor, block = meta.chunk >> 1;
    const start = await callNative("ProStretchFolder", "stemsRun", { model: meta.id, url: file.uri, rate: meta.sampleRate, chunk: meta.chunk, nfft: meta.nfft, hop: meta.hop, sources: meta.stems.length,
      layout: meta.layout || "scnet", ...(meta.window ? { window: meta.window } : {}), ...(typeof meta.normalized === "boolean" ? { normalized: meta.normalized } : {}), wave: !!meta.wave, residual: !!meta.residual, headroom: STEM_HEADROOM, rest: this.rest });
    job.ep = "native";
    let blocks = 0, sec = 0, told = false;
    for (;;) {
      if (job.stop && !told) { told = true; try { await callNative("ProStretchFolder", "stemsCancel"); } catch { /* check the state next round */ } }
      const s = await callNative("ProStretchFolder", "stemsPoll");
      for (const b of s.blocks || []) {
        const buf = await (await fetch(/^https?:/.test(b.url) ? b.url : cap.convertFileSrc(b.url))).arrayBuffer();
        await req(d.transaction("pcm", "readwrite").objectStore("pcm").put(pick(new Int16Array(buf)), [key, b.index]));
        blocks = Math.max(blocks, b.index + 1);
      }
      if (s.blocks && s.blocks.length) callNative("ProStretchFolder", "stemsDrop", { urls: s.blocks.map((b) => b.url) }).catch(() => {});
      sec = s.sec || sec; job.pct = s.total ? s.done / s.total : 0; onProgress?.({ pct: job.pct, sec, ep: job.ep });
      if (s.state !== "running" && !(s.blocks && s.blocks.length)) {
        if (s.state === "done") return { blocks, sec, length: start.length, block, scale: start.scale };      // scale: how much headroom the native side actually left (it reports this itself)
        if (s.state === "stopped") return null;
        throw new Error(`native: ${s.message || s.state}`);
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  // ---- separated songs
  /** cacheKeys of separated songs (for the "separated" mark in the song list) */
  async keys() { return await (await this._tx("info", "readonly", (st) => req(st.getAllKeys()))); }
  async info(key) { return (await (await this._tx("info", "readonly", (st) => req(st.get(key))))) || null; }
  async remove(key) {
    await this._tx(["info", "pcm"], "readwrite", (a, b) => { a.delete(key); b.delete(IDBKeyRange.bound([key, 0], [key, Infinity])); });
    this._changed();
  }
  async removeAll() { await this._tx(["info", "pcm"], "readwrite", (a, b) => { a.clear(); b.clear(); }); this._changed(); }
  /** how many songs are separated and how much space they take (bytes, estimated at 16 bits) */
  async usage() {
    let songs = 0, bytes = 0;
    await this._tx("info", "readonly", (st) => { st.openCursor().onsuccess = (e) => { const c = e.target.result; if (c) { songs++; bytes += c.value.length * c.value.stems.length * 4; c.continue(); } }; });
    return { songs, bytes };
  }
  /**
   * read some stems (whole song): { sampleRate, length, stems: { name: [L, R] (Float32Array) } }; not separated → null
   * @param {string[]} [names] only these (saves memory); omitted = all
   */
  async load(key, names) {
    const inf = await this.info(key);
    if (!inf) return null;
    const want = inf.stems.map((n, i) => (!names || names.includes(n) ? i : -1)).filter((i) => i >= 0);
    const out = {}; for (const i of want) out[inf.stems[i]] = [new Float32Array(inf.length), new Float32Array(inf.length)];
    const d = await this.db(), unit = stemUnit(inf);
    for (let k = 0; k < inf.blocks; k++) {
      const pcm = await req(d.transaction("pcm", "readonly").objectStore("pcm").get([key, k]));
      if (!pcm) return null;                                        // missing blocks: treat as not separated
      const count = pcm.length / (inf.stems.length * 2), at = k * inf.block;
      for (const i of want) for (let ch = 0; ch < 2; ch++) { const dst = out[inf.stems[i]][ch], o = (i * 2 + ch) * count; for (let j = 0; j < count; j++) dst[at + j] = pcm[o + j] * unit; }
    }
    return { sampleRate: inf.sampleRate, length: inf.length, model: inf.model, stems: out };
  }

  /**
   * read only a section: some stems' audio for samples [from, to) → { name: [L, R] (Float32Array, length to − from) }. Not separated / missing blocks → null.
   * reading whole songs takes memory proportional to their length (four stems, 35 minutes ≈ 3 GB), so preview and export both read section by section (see stem-mix.js)
   */
  async readRange(key, names, from, to, inf) {
    inf = inf || await this.info(key);
    if (!inf) return null;
    from = Math.max(0, Math.min(inf.length, Math.floor(from))); to = Math.max(from, Math.min(inf.length, Math.ceil(to)));
    const want = inf.stems.map((n, i) => (names.includes(n) ? i : -1)).filter((i) => i >= 0), out = {};
    for (const i of want) out[inf.stems[i]] = [new Float32Array(to - from), new Float32Array(to - from)];
    if (to === from) return out;
    const d = await this.db(), unit = stemUnit(inf);
    for (let k = Math.floor(from / inf.block), last = Math.floor((to - 1) / inf.block); k <= last; k++) {
      const pcm = await req(d.transaction("pcm", "readonly").objectStore("pcm").get([key, k]));
      if (!pcm) return null;
      const count = pcm.length / (inf.stems.length * 2), at = k * inf.block, a = Math.max(from, at), b = Math.min(to, at + count);
      for (const i of want) for (let ch = 0; ch < 2; ch++) { const dst = out[inf.stems[i]][ch], o = (i * 2 + ch) * count - at; for (let j = a; j < b; j++) dst[j - from] = pcm[o + j] * unit; }
    }
    return out;
  }
  /** go through block by block (for drawing waveforms): cb(block number, Int16Array, samples per line in this block, start) stops when it returns false. Missing blocks → false */
  async eachBlock(key, cb, inf) {
    inf = inf || await this.info(key);
    if (!inf) return false;
    const d = await this.db();
    for (let k = 0; k < inf.blocks; k++) {
      const pcm = await req(d.transaction("pcm", "readonly").objectStore("pcm").get([key, k]));
      if (!pcm) return false;
      if (cb(k, pcm, pcm.length / (inf.stems.length * 2), k * inf.block) === false) return true;
    }
    return true;
  }

  // ---- separation
  get busy() { return !!this.job; }
  /**
   * Separate a song into stems. One song at a time.
   * @param {{ key: string, channels: Float32Array[], sampleRate: number, modelId: string,
   *           file?: any,                  // the song's file: with a uri and a natively installed model the native side decodes and computes (channels is not used then)
   *           keep?: string[] | null,      // store only these stems (see below); omitted = all
   *           onProgress?: (p: { pct: number, sec: number, ep: string }) => void }} o
   * @returns {Promise<"done" | "stopped">}  throws on error
   */
  async separate({ key, channels, sampleRate, modelId, file, keep, onProgress }) {
    if (this.job) throw new Error("busy");
    const job = this.job = { key, worker: null, pct: 0, ep: "", stop: false };
    try {
      const rec = await this.modelBytes(modelId);
      if (!rec) throw new Error("model not installed");
      const meta = rec.meta, all = meta.residual ? [...meta.stems, meta.residual] : meta.stems;
      // keep = store only these stems (saves space; batch separation's "save space" keeps only the vocals). The model still computes everything; the choice is made when storing
      const idx = keep && keep.length ? all.map((n, i) => (keep.includes(n) ? i : -1)).filter((i) => i >= 0) : [];
      const names = idx.length ? idx.map((i) => all[i]) : all;
      const pick = !idx.length || idx.length === all.length ? (pcm) => pcm : (pcm) => { const count = pcm.length / (all.length * 2), out = new Int16Array(idx.length * 2 * count); idx.forEach((i, j) => out.set(pcm.subarray(i * 2 * count, (i + 1) * 2 * count), j * 2 * count)); return out; };
      if (nativeFor(meta, file)) {
        job.native = true;
        const res = await this._separateNative(job, key, meta, file, onProgress, pick);
        if (!res) { await this.remove(key); return "stopped"; }
        await this._tx("info", "readwrite", (st) => st.put({ model: meta.id, stems: names, full: names.length === all.length, sampleRate: meta.sampleRate, length: res.length, block: res.block, blocks: res.blocks, sec: res.sec, scale: res.scale, at: Date.now() }, key));
        this._changed();
        return "done";
      }
      if (!rec.parts && !(rec.bytes && rec.bytes.byteLength)) throw new Error("native-only model");      // installed for the native side only: nothing here to run
      const [l, r] = await resample(channels, sampleRate, meta.sampleRate);
      if (job.stop) return "stopped";
      await this.remove(key);                                       // delete the old copy first (re-separating with another model)
      const block = meta.chunk >> 1, d = await this.db(), length = l.length;
      if (job.stop) return "stopped";                               // cancelled while the old copy was being deleted: there was no thread yet to tell
      const worker = job.worker = new Worker(new URL("./separate-worker.js", import.meta.url), { type: "module" });
      const result = await new Promise((resolve, reject) => {
        let pending = Promise.resolve(), blocks = 0;
        worker.onerror = (e) => reject(new Error(e.message || "worker failed"));
        worker.onmessage = (e) => {
          const m = e.data;
          if (m.type === "ready") job.ep = m.ep;
          else if (m.type === "block") { const k = m.start / block; blocks = Math.max(blocks, k + 1); pending = pending.then(() => req(d.transaction("pcm", "readwrite").objectStore("pcm").put(pick(m.pcm), [key, k]))); pending.catch(reject); }
          else if (m.type === "progress") { job.pct = m.done / m.total; onProgress?.({ pct: job.pct, sec: m.sec, ep: job.ep }); }
          else if (m.type === "done") pending.then(() => resolve({ blocks, sec: m.sec }), reject);
          else if (m.type === "stopped") resolve(null);
          else if (m.type === "error") reject(new Error(m.message));
        };
        const model = rec.parts ? rec.bytes : rec.bytes.slice(0);     // give the thread a copy (transferring would empty the library's copy); a block joined from pieces is new anyway and is given directly
        worker.postMessage({ type: "run", model, meta: { family: meta.family, layout: meta.layout, window: meta.window, normalized: meta.normalized, wave: !!meta.wave, residual: !!meta.residual, chunk: meta.chunk, nfft: meta.nfft, hop: meta.hop, sources: meta.stems.length }, left: l, right: r, rest: this.rest }, [model, l.buffer, r.buffer]);
      });
      if (!result) { await this.remove(key); return "stopped"; }
      await this._tx("info", "readwrite", (st) => st.put({ model: meta.id, stems: names, full: names.length === all.length, sampleRate: meta.sampleRate, length, block, blocks: result.blocks, sec: result.sec, scale: STEM_HEADROOM, at: Date.now() }, key));
      this._changed();
      return "done";
    } catch (err) { try { await this.remove(key); } catch { /* if it cannot be deleted, leave it; re-separating overwrites it next time */ } throw err; }
    finally { try { job.worker?.terminate(); } catch { /* already gone */ } this.job = null; this._changed(); }
  }
  /** stop the song in progress */
  cancel() { const j = this.job; if (!j) return; j.stop = true; try { j.worker?.postMessage({ type: "stop" }); } catch { /* the thread is already gone */ } }
}

/** change the sample rate (the browser's own resampler). Mono songs are duplicated into two channels */
export async function resample(channels, from, to) {
  const l = channels[0], r = channels[1] || channels[0];
  if (from === to) return [new Float32Array(l), new Float32Array(r)];
  const n = Math.max(1, Math.round(l.length * to / from)), Ctx = self.OfflineAudioContext || self.webkitOfflineAudioContext;
  const ctx = new Ctx(2, n, to), buf = ctx.createBuffer(2, l.length, from);
  buf.getChannelData(0).set(l); buf.getChannelData(1).set(r);
  const src = ctx.createBufferSource(); src.buffer = buf; src.connect(ctx.destination); src.start();
  const out = await ctx.startRendering();
  return [new Float32Array(out.getChannelData(0)), new Float32Array(out.getChannelData(1))];
}

/** decode an audio file straight into two channels at a given sample rate (the browser resamples while decoding). Independent of the player: works before playback has started */
export async function decodeAt(file, rate) {
  const Ctx = self.OfflineAudioContext || self.webkitOfflineAudioContext, ctx = new Ctx(2, 1, rate);
  const buf = await decodeWhole(ctx, file);                    // (a FLAC with malformed tags is retried with the audio only)
  const ch = stereoOf(buf), l = ch[0], r = ch[1] || l;      // surround is folded down, as it is for playback
  return buf.sampleRate === rate ? [l, r] : resample([l, r], buf.sampleRate, rate);
}
