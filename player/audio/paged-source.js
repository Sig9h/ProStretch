// paged-source.js — the "paged source": a song's audio is not kept whole in memory; each section is fetched when needed.
//
// The player (player.loadPaged), BPM analysis and the export panel only know this interface, whatever is behind it. Three implementations:
//   · ChunkedSource (chunked.js)      in the browser: cut the file into small pieces and let the browser decode them
//   · NativePcmSource (native-pcm.js) in the app: call the system decoder
//   · MemorySource (here)             fallback when neither works: the whole song is already decoded, wrapped in the same shape
//
// Interface (every PagedSource subclass must have):
//   kind         which kind / format ("flac", "aac", "native", "memory"…), for logs and tests
//   length       samples in the whole song (at the output sample rate)
//   sampleRate   output sample rate (the one requested on open, usually the sound card's)
//   rate         the file's own sample rate
//   pageSize     samples per page
//   pages        number of pages; duration = length of the song in seconds
//   getPage(i)            → Promise<[L, R]>   page i (implementations may cache; the playback thread requests missing pages)
//   readOut(from, count)  → Promise<[L, R]>   count samples from sample from at the output sample rate (not cached; for export and waveform scans).
//                                                the two channels may be two views of the same memory: copy each first if they are to be transferred to threads separately
//   read(fromSec, toSec)  → Promise<{ channels, sampleRate }>   audio for this time range, at a sample rate chosen by the implementation (for BPM, usually the file's own)
//   close()               no longer needed: drop caches, close the file on the native side
//   peaks(bins, from, count) → Promise<number[]>   optional (hasPeaks): the whole song in bins bins, the loudness of each of bins [from, from + count).
//                                                only where the native side can compute it directly; otherwise the caller reads the audio and computes it
import { releaseBuffers } from "../core.js";

/** Which files count as lossless by name, and from what size a file is "long" (bytes): long files are decoded section by section for playback, shorter ones whole */
export const LOSSLESS_NAME = /\.(wav|wave|aif|aiff|aifc|flac)$/i;
export const LONG_LOSSY = 24 << 20, LONG_LOSSLESS = 120 << 20;

export class PagedSource {
  /** @param {{ kind: string, length: number, sampleRate: number, rate?: number, pageSize: number }} o */
  constructor({ kind, length, sampleRate, rate = sampleRate, pageSize }) {
    this.kind = kind; this.length = length; this.sampleRate = sampleRate; this.rate = rate; this.pageSize = pageSize;
    this._cache = new Map(); this._pending = new Map(); this._cacheRound = 0;       // see _cachedPage
  }
  get pages() { return Math.ceil(this.length / this.pageSize); }
  get duration() { return this.length / this.sampleRate; }
  /** whether it can compute loudness itself (the peaks method) */
  get hasPeaks() { return typeof this.peaks === "function"; }
  /** @returns {Promise<Float32Array[]>} */
  getPage(_i) { throw new Error(`${this.constructor.name}: getPage is not implemented`); }
  /** @returns {Promise<Float32Array[]>} */
  readOut(_from, _count) { throw new Error(`${this.constructor.name}: readOut is not implemented`); }
  /** default: read at the output sample rate (subclasses that can provide the file's own rate implement it themselves) */
  async read(fromSec, toSec) {
    const a = Math.max(0, Math.round(fromSec * this.sampleRate)), b = Math.min(this.length, Math.max(a + 1, Math.round(toSec * this.sampleRate)));
    return { channels: await this.readOut(a, b - a), sampleRate: this.sampleRate };
  }
  close() {}
  /**
   * Page i through a small cache, for implementations that have to decode a page to get it: the `keep` most recently used pages stay in memory,
   * and a page being fetched is fetched once however many ask for it meanwhile. load() → Promise<[L, R]> fetches the page
   */
  _cachedPage(i, load, keep) {
    const cache = this._cache, pending = this._pending, round = this._cacheRound;
    if (cache.has(i)) { const v = cache.get(i); cache.delete(i); cache.set(i, v); return Promise.resolve(v); }
    if (pending.has(i)) return pending.get(i);
    const done = () => { if (pending.get(i) === p) pending.delete(i); };
    const p = load().then((v) => {
      done();
      if (round === this._cacheRound) { cache.set(i, v); while (cache.size > keep) cache.delete(cache.keys().next().value); }      // the pages were dropped meanwhile (closed): hand this one over without keeping it
      return v;
    }, (e) => { done(); throw e; });
    pending.set(i, p);
    return p;
  }
  /** forget the cached pages; pages still being fetched are handed over but not kept */
  _dropPages() { this._cache.clear(); this._pending.clear(); this._cacheRound++; }
}

/**
 * Wrap whole-song decoded audio as a paged source: preview and export take small sections from this one copy, without storing another full copy.
 * pack = keep it packed to 16 bits (first scaled up to full scale by the peak, quantisation noise 96 dB below the peak) and free the original floats right away: half the memory
 */
export class MemorySource extends PagedSource {
  /** @param {Float32Array[]} ch one or two channels (one = the same on both sides) */
  constructor(ch, rate, pageSize, pack = false) {
    super({ kind: "memory", length: ch[0].length, sampleRate: rate, pageSize });
    this.packed = !!pack; this._k = 1;
    let L = ch[0], R = ch[1] || ch[0];
    if (pack) {
      const n = this.length;
      let peak = 1e-9; for (const a of R === L ? [L] : [L, R]) for (let i = 0; i < n; i++) { const v = a[i] < 0 ? -a[i] : a[i]; if (v > peak) peak = v; }
      const q = (a) => { const o = new Int16Array(n), g = 32767 / peak; for (let i = 0; i < n; i++) o[i] = Math.round(a[i] * g); return o; };
      const l = q(L), r = R === L ? l : q(R);
      releaseBuffers(ch); L = l; R = r; this._k = peak / 32767;
    }
    this._l = L; this._r = R;
  }
  _cut(a, from, n) {
    if (!this.packed) return a.slice(from, from + n);
    const o = new Float32Array(n), k = this._k; for (let i = 0; i < n; i++) o[i] = a[from + i] * k; return o;
  }
  _two(from, n) { n = Math.max(0, Math.min(n, this.length - from)); return Promise.resolve([this._cut(this._l, from, n), this._cut(this._r, from, n)]); }
  getPage(i) { return this._two(i * this.pageSize, this.pageSize); }
  readOut(from, count) { return this._two(Math.max(0, from), count); }
  close() { if (this._l) releaseBuffers(this._r === this._l ? [this._l] : [this._l, this._r]); this._l = this._r = null; }
}
