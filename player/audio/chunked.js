// chunked.js — decoding in chunks on demand in the browser: the whole song is never decoded into PCM in memory. Supports MP3,
// WAV / AIFF, FLAC, m4a (AAC-LC), OGG (Vorbis / Opus) (how each is cut: see chunk-formats.js);
// this file handles the shared parts: cutting MP3, resampling between sample rates, pages and caching. The notes below are about MP3.
//
// Why: a one-hour 320 kbps MP3 decodes to 1.4 GB of float data (48 kHz stereo); a computer copes, a phone does not have the memory and cannot play it at all;
// decoding also takes several seconds. Here only the small part around the playhead is decoded (a page is about 11 s), and the playback thread asks for pages as it reaches them (see paged in stretch-worklet.js).
//
// How pages join seamlessly:
//   1. First scan the whole file's MP3 frames (headers only, recording where each frame is in the file), giving a frame number ↔ byte position table.
//   2. A stretch of audio = decode the frames around it: start 10 frames before the target (MP3's "bit reservoir" refers to data in earlier frames,
//      and there is overlap-add with the previous frame, so the first decoded frames are wrong and are dropped), decoding at the file's own sample rate (the browser does not resample, so samples are exact).
//   3. "The first sample decoded from frame m is which sample of the whole song": off by a fixed, decoder-dependent offset. Calibrated once when the file is opened:
//      decode a stretch from frame 0, then one from a little over a hundred frames in (further in when the song is silent there), and compare sample by sample to find the offset.
//      An exact match is taken first; otherwise the position with the smallest error, if that error is much smaller than the signal. With neither, chunking is not used and the whole song is decoded instead.
//   4. When the file's sample rate differs from the sound card's (a 44.1 kHz song on a 48 kHz card), resample here (windowed sinc; each output sample depends only on the original samples,
//      so paged and whole-song results are the same and there is no step at the seams).
import { openFormat, alignChunks, hasSignal, id3v2Size, CALIBRATE_AT, SampleReader, WEBKIT } from "./chunk-formats.js";
import { releaseBuffers, decodeData, stereoOf } from "../core.js";
import { PagedSource, LOSSLESS_NAME, LONG_LOSSY, LONG_LOSSLESS } from "./paged-source.js";

const SPF_TABLE = { 3: 1152, 2: 576, 0: 576 };            // MPEG version → samples per frame (Layer III)
const BITRATES = {
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0],   // MPEG-1 Layer III
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],       // MPEG-2 / 2.5 Layer III
};
const RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
const PREROLL = 10, TAIL = 4;                               // extra frames decoded before and after each request (then dropped)
export const PAGE = 1 << 19;                                // output samples per page (about 10.9 s at 48 kHz)
const KEEP = 4;                                             // maximum number of decoded pages kept (the main thread's cache)
const RESAMPLE_STEP = 65536;                                // output samples resampled between two pauses for the main thread
export const TAPS = 32, PHASES = 512;                              // resampling: each output sample looks at 32 original samples; fractional positions in 512 steps

/** frame header → { len (bytes), spf, rate, version } or null */
function header(b, i) {
  if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
  const ver = (b[i + 1] >> 3) & 3, layer = (b[i + 1] >> 1) & 3;
  if (ver === 1 || layer !== 1) return null;                // reserved values; Layer III only
  const bi = b[i + 2] >> 4, si = (b[i + 2] >> 2) & 3, pad = (b[i + 2] >> 1) & 1;
  if (bi === 0 || bi === 15 || si === 3) return null;
  const rate = RATES[ver][si], br = BITRATES[ver === 3 ? 1 : 2][bi] * 1000;
  const len = Math.floor(((ver === 3 ? 144 : 72) * br) / rate) + pad;
  return { len, spf: SPF_TABLE[ver], rate, version: ver };
}

/** Scan the whole file and record where each frame is. Returns { offsets: Uint32Array (frames + 1, the last one is the end), rate, spf } or null (not MP3 / scan failed) */
async function indexFrames(file) {
  const size = file.size, BLOCK = 4 << 20;
  let pos = 0, buf = new Uint8Array(0), bufStart = 0;
  const read = async (at, need) => {                          // make sure [at, at + need) is in buf
    if (at >= bufStart && at + need <= bufStart + buf.length) return true;
    if (at >= size) return false;
    buf = new Uint8Array(await file.slice(at, Math.min(size, at + Math.max(need, BLOCK))).arrayBuffer()); bufStart = at;
    return at + need <= bufStart + buf.length;
  };
  // skip a leading ID3v2 tag (the cover can be several MB)
  if (await read(0, 10)) pos = id3v2Size(buf);
  let offsets = new Uint32Array(1 << 16), n = 0, first = null, misses = 0;
  while (pos + 4 <= size) {
    if (!(await read(pos, 4))) break;
    const h = header(buf, pos - bufStart);
    if (h && (!first || (h.rate === first.rate && h.spf === first.spf))) {
      // for the first frame also require the next one to be a frame header, so a stray 0xFFE in the data is not taken for a frame
      if (!first) { if (!(await read(pos, h.len + 4)) || !header(buf, pos - bufStart + h.len)) { pos++; if (++misses > 1 << 20) return null; continue; } first = h; }
      if (n + 1 >= offsets.length) { const o = new Uint32Array(offsets.length * 2); o.set(offsets); offsets = o; }
      offsets[n++] = pos; pos += h.len;
    } else if (first && size - pos < 1024) break;               // trailing ID3v1 / APE tags
    else { pos++; if (++misses > 1 << 20) return null; }
  }
  if (!first || n < 400) return null;
  offsets[n] = Math.min(pos, size);
  return { offsets: offsets.slice(0, n + 1), frames: n, rate: first.rate, spf: first.spf };
}

let decodeCtx = null;
/** decode a piece of a file (bytes that decode on their own) at the file's own sample rate (no resampling) → [L, R] */
async function decodeBytes(bytes, rate) {
  const Ctx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!decodeCtx || decodeCtx.sampleRate !== rate) decodeCtx = new Ctx(2, 1, rate);
  const buf = await decodeData(decodeCtx, bytes);
  // no copy: use the two blocks the decoder returns directly (surround folded down into them, see stereoOf in core.js).
  // openChunked hands them back right after use (releaseBuffers) instead of waiting for garbage collection
  const ch = stereoOf(buf, WEBKIT);                           // the other channels' blocks: handed back at once where that helps (see ChunkedSource.free)
  return [ch[0], ch[1] || ch[0]];
}

/** windowed-sinc coefficient table (PHASES fractional positions × TAPS) */
export function sincTable(cut) {
  const t = new Float32Array(PHASES * TAPS), half = TAPS / 2;
  for (let p = 0; p < PHASES; p++) {
    const frac = p / PHASES; let sum = 0;
    for (let k = 0; k < TAPS; k++) {
      const x = k - half + 1 - frac, w = 0.42 + 0.5 * Math.cos((Math.PI * x) / half) + 0.08 * Math.cos((2 * Math.PI * x) / half);   // Blackman
      const s = x === 0 ? 1 : Math.sin(Math.PI * cut * x) / (Math.PI * cut * x);
      const v = Math.abs(x) >= half ? 0 : cut * s * w; t[p * TAPS + k] = v; sum += v;
    }
    for (let k = 0; k < TAPS; k++) t[p * TAPS + k] /= sum;     // DC gain = 1
  }
  return t;
}
/**
 * Resample one stretch with a table from sincTable: output samples [a, b) of a block whose first sample is output sample n0, written to out[0] / out[1].
 * src = [L, R] at the original rate, starting at original sample s0; q = original rate ÷ output rate.
 * Each output sample looks only at the original samples around it, so the result does not depend on where a block starts or ends
 */
export function resampleInto(out, src, s0, n0, a, b, q, table) {
  const half = TAPS / 2;
  for (let j = a; j < b; j++) {
    const x = (n0 + j) * q, i = Math.floor(x), p = Math.min(PHASES - 1, Math.round((x - i) * PHASES)), base = i - half + 1 - s0, tb = p * TAPS;
    let l = 0, r = 0;
    for (let k = 0; k < TAPS; k++) { const w = table[tb + k]; l += w * src[0][base + k]; r += w * src[1][base + k]; }
    out[0][j] = l; out[1][j] = r;
  }
}

/** The MP3 reader: { kind, rate, length, native(from, to) } (same shape as the other formats in chunk-formats.js). Not MP3 / calibration mismatch → null */
class Mp3Reader extends SampleReader {
  /** open: returns this object on success, null if it cannot be opened */
  static async open(file, decode) { return new Mp3Reader()._open(file, decode); }
  async _open(file, decode) {
    this.file = file;
    this.decode = decode;
    const idx = await indexFrames(this.file);
    if (!idx) return null;
    ({ offsets: this.offsets, frames: this.frames, rate: this.rate, spf: this.spf } = idx);
    // ---- calibration: the first sample decoded from frame m = sample m·spf + delta of the whole song
    // It is measured where the song has sound (silence matches at every offset and says nothing): a few seconds in, and further in when that stretch is silent
    const probe = (PREROLL + 4) * this.spf; const N = 4096;
    this.delta = null;
    for (const m of CALIBRATE_AT) {
      if (m !== CALIBRATE_AT[0] && m + 120 > this.frames) break;
      const test = await this.decode(await this.bytesOf(m - PREROLL, m + 120), this.rate);
      if (!hasSignal(test[0], probe, N)) continue;
      const ref = await this.decode(await this.bytesOf(0, m + 120), this.rate);
      for (let s = -4 * this.spf; s <= 4 * this.spf; s++) {
        const base = (m - PREROLL) * this.spf + s;                      // test[i] ↔ ref[base + i]
        if (base + probe < 0 || base + probe + N > ref[0].length) continue;
        let bad = false;
        for (let i = probe; i < probe + N; i += 3) if (Math.abs(test[0][i] - ref[0][base + i]) > 1e-6) { bad = true; break; }
        if (!bad) { this.delta = s; break; }
      }
      // Not every decoder starting mid-stream matches decoding from the start exactly (Firefox's is off a tiny bit): when no exact match is found, take the position with the smallest error,
      // which counts if the error is much smaller than the signal (within 2% of the energy)
      if (this.delta == null) this.delta = alignChunks(ref[0], test[0], (m - PREROLL) * this.spf, probe, 4 * this.spf);
      break;
    }
    if (this.delta == null) return null;                              // no match, or no sound anywhere it was tried: this song is decoded whole
    const nativeLen = this.frames * this.spf + this.delta;
    this.kind = "mp3";
    this.length = nativeLen;
    return this;
  }
  bytesOf(a, b) { return this.file.slice(this.offsets[a], this.offsets[Math.min(b, this.frames)]).arrayBuffer(); }
  startOf(mf) { return mf === 0 ? 0 : mf * this.spf + this.delta; }       // position in the whole song of the first sample decoded from frame mf
  /** samples [from, to) of the whole song at the original sample rate (zero-padded beyond both ends) */
  async native(from, to) {
    const out = [new Float32Array(to - from), new Float32Array(to - from)];
    const a = Math.max(0, Math.floor((from - this.delta) / this.spf) - PREROLL), b = Math.min(this.frames, Math.ceil((to - this.delta) / this.spf) + TAIL);
    if (b <= a) return out;
    const d = await this.decode(await this.bytesOf(a, b), this.rate), t0 = this.startOf(a);
    const lo = Math.max(from, t0), hi = Math.min(to, t0 + d[0].length - (b < this.frames ? TAIL * this.spf : 0));
    for (let c = 0; c < 2; c++) if (hi > lo) out[c].set(d[c].subarray(lo - t0, hi - t0), lo - from);
    return out;
  }
}

/**
 * The paged source for chunked decoding in the browser (interface: see paged-source.js). reader = a reader for some format ({ kind, rate, length, native(from, to) },
 * see chunk-formats.js and Mp3Reader above): it only answers "what are samples from to to at the file's own sample rate"; resampling, pages, caching and queueing are handled here.
 */
export class ChunkedSource extends PagedSource {
  constructor(reader, outRate, pageSize, live) {
    const q = reader.rate / outRate;
    super({ kind: reader.kind, length: Math.floor(reader.length / q), sampleRate: outRate, rate: reader.rate, pageSize });
    this._reader = reader; this._q = q; this._live = live;
    this._table = reader.rate === outRate ? null : sincTable(Math.min(1, 1 / q) * 0.94);
    this._chain = Promise.resolve();                          // decode page by page in the requested order (decoding several pages at once makes the most urgent one slower)
  }
  /**
   * The float data the decoder returned in this round is done with: hand it back right away.
   * Every small chunk decoded produces a new copy; once copied into the result it is useless, but browsers (WebKit in particular) take a long time to collect it, and reading through a file can pile up one or two hundred MB.
   * Only handed back like this on WebKit: measured (reading the same 75 MB FLAC from start to end), Safari's peak goes 171 → 140 MB;
   * Chrome instead rises from 79 to 113–153 MB: its own garbage collection keeps up anyway, and memory "transferred away" is only freed once the message channel is collected;
   * Firefox is worse: reading a 37-minute FLAC from start to end takes 268 MB more without it, and with it rises to 1010 MB (transferred memory is never freed)
   */
  static free(live) { if (WEBKIT) for (const d of live) releaseBuffers(d); live.length = 0; }
  /** [from, to) at the file's own sample rate. So that "this round" is well defined, all reads queue up one at a time (_queue) */
  async _native(from, to) { try { return await this._reader.native(from, to); } finally { ChunkedSource.free(this._live); } }
  /** [n0, n1) at the output sample rate: cut directly at the same rate; otherwise resample from the original samples (each output sample looks only at nearby original samples, so paging changes nothing) */
  async _span(n0, n1) {
    const table = this._table, q = this._q;
    if (!table) return this._native(n0, n1);
    const half = TAPS / 2, s0 = Math.floor(n0 * q) - half, s1 = Math.ceil(n1 * q) + half + 1, n = n1 - n0;
    const src = await this._native(s0, s1), out = [new Float32Array(n), new Float32Array(n)];
    for (let a = 0; a < n; a += RESAMPLE_STEP) {
      if (a) await new Promise((r) => setTimeout(r, 0));                             // yield to the main thread so the UI does not stall
      resampleInto(out, src, s0, n0, a, Math.min(n, a + RESAMPLE_STEP), q, table);
    }
    if (WEBKIT) releaseBuffers(src);                           // original samples used for resampling: done with
    return out;
  }
  _queue(fn) { return (this._chain = this._chain.catch(() => {}).then(fn)); }
  getPage(i) { return this._cachedPage(i, () => this._queue(() => this._span(i * this.pageSize, Math.min(this.length, (i + 1) * this.pageSize))), KEEP); }
  readOut(from, count) { const a = Math.max(0, from); return this._queue(() => this._span(a, a + Math.max(0, Math.min(count, this.length - a)))); }
  /** audio [fromSec, toSec) at the file's own sample rate (for BPM measurement and waveforms; not resampled) */
  read(fromSec, toSec) { const rate = this.rate; return this._queue(async () => ({ channels: await this._native(Math.round(fromSec * rate), Math.round(toSec * rate)), sampleRate: rate })); }
  close() { this._dropPages(); }
}

/**
 * Open a chunked-decoding source. outRate = sound-card sample rate, size = samples per page.
 * Returns null if it cannot be chunked (unknown format, self-check mismatch, a piece the browser will not decode): never throws for those, the caller decodes the whole song instead
 */
export async function openChunked(file, outRate, size = PAGE) {
  // every block the decoder produces in this round is remembered (live), and ChunkedSource.free hands them back when done
  const live = [], decode = async (bytes, rate) => { const d = await decodeBytes(bytes, rate); live.push(d); return d; };
  let reader = null;
  try { reader = (/\.mp3$/i.test(file.name || "") ? await Mp3Reader.open(file, decode).catch(() => null) : null) || await openFormat(file, decode).catch(() => null); }
  finally { ChunkedSource.free(live); }                       // the blocks used for calibration at open time
  return reader ? new ChunkedSource(reader, outRate, size, live) : null;
}

const MP3_MIN = 40 << 20;
const LOSSY = /\.(m4a|mp4|ogg|oga|opus)$/i;
/**
 * Whether to chunk this file. For playback only large files are chunked (small files decode faster whole and start sooner): MP3 from 40 MB, other lossy formats from 24 MB, lossless from 120 MB.
 * any = chunk whenever the format is recognised (the export panel: start-up time does not matter, only that the whole song stays out of memory). Recognised does not mean it will open: if openChunked returns null, fall back to whole-song decoding
 */
export const canChunk = (file, any = false) => {
  const name = (file && file.name) || "";
  if (!file) return false;
  if (/\.mp3$/i.test(name)) return any || file.size > MP3_MIN;
  if (/\.(aif|aiff|aifc)$/i.test(name)) return true;                              // AIFF: Chrome cannot decode it whole, so this is the only way
  if (LOSSLESS_NAME.test(name)) return any || file.size > LONG_LOSSLESS;
  if (LOSSY.test(name)) return any || file.size > LONG_LOSSY;
  return false;
};
