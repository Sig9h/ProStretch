// chunk-formats.js — how to "decode just a section" of formats other than MP3 (used by chunked.js).
//
// The browser's decodeAudioData only does "whole file in, whole-song PCM out". To decode one section, the file must be cut into a small, independently decodable piece first:
//   · WAV / AIFF: already uncompressed PCM; read the file at the right position and convert to float, no decoder needed
//   · FLAC: every frame is independent. Find frame headers (sync code + header CRC-8 + a sample number that follows on from the previous frame), cut out the needed frames, and prepend a file header
//   · AAC-LC in m4a / mp4: read the container's sample table (where each frame is and how big), and wrap each needed frame in an ADTS header
//   · Vorbis / Opus in OGG: cut by page; each page records "how many samples up to this page" (granule). The header packets are repackaged as pages at the front,
//     and the data pages' sequence numbers, granules and checksums are rewritten into a stream that starts from the beginning
// All the cutting is our own code; decoding is still done by the browser, with no third-party decoder.
//
// Each format provides a "reader": { kind, rate, length, native(from, to) → Promise<[L, R]> }
//   rate = the decoded sample rate; length = samples in the whole song; native = samples [from, to) of the whole song at that rate (zero-padded beyond both ends).
// The timeline matches decoding "the whole file with decodeAudioData" (test/player/chunk-compare.js compared real files sample by sample).
// Unrecognised files, or ones failing their own self-check, return null: the caller falls back to whole-song decoding.

import { downmixGains } from "../core.js";

const rd = async (file, a, b) => new Uint8Array(await file.slice(Math.max(0, a), Math.max(0, Math.min(file.size, b))).arrayBuffer());
const tag = (u, o) => String.fromCharCode(u[o], u[o + 1], u[o + 2], u[o + 3]);
const be32 = (u, o) => ((u[o] << 24) | (u[o + 1] << 16) | (u[o + 2] << 8) | u[o + 3]) >>> 0;
const le32 = (u, o) => (u[o] | (u[o + 1] << 8) | (u[o + 2] << 16) | (u[o + 3] << 24)) >>> 0;
const be16 = (u, o) => (u[o] << 8) | u[o + 1];
const le16 = (u, o) => u[o] | (u[o + 1] << 8);
const zeros = (n) => [new Float32Array(Math.max(0, n)), new Float32Array(Math.max(0, n))];
/** WebKit (Safari, and every browser and web view on iOS): its decoders and its memory handling differ in ways the readers have to allow for */
const UA = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
export const WEBKIT = /AppleWebKit/.test(UA) && !/Chrome|Chromium|Edg\//.test(UA);
/** length of a leading ID3v2 tag (header, body, footer) given the file's first 10 bytes; 0 if the file does not start with one */
export const id3v2Size = (b) => (b.length >= 10 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33 ? 10 + (((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f)) + (b[5] & 0x10 ? 10 : 0) : 0);
const cat = (parts) => { let n = 0; for (const p of parts) n += p.length; const o = new Uint8Array(n); let at = 0; for (const p of parts) { o.set(p, at); at += p.length; } return o; };

/**
 * Walk a FLAC file's metadata blocks from pos (just after "fLaC"), at most max of them: each(type, at, len) is called for every block (at = where its body starts in the file).
 * Returns where the audio frames start (the end of the block marked as last, or of the last one walked), or -1 if the file ends inside the headers or each() returned false.
 * Shared with the tag reader (library/tags.js)
 */
export async function flacBlocks(file, pos, max, each) {
  for (let guard = 0; guard < max; guard++) {
    const h = await rd(file, pos, pos + 4); if (h.length < 4) return -1;
    const len = (h[1] << 16) | (h[2] << 8) | h[3];
    if ((await each(h[0] & 0x7f, pos + 4, len)) === false) return -1;
    pos += 4 + len;
    if (h[0] & 0x80) break;
  }
  return pos;
}
/**
 * Find a top-level box of an MP4 file by type, skipping the boxes before it one by one (at most max; moov may be at the end of the file).
 * Returns { at (where the box starts), s (where its content starts), e (where it ends) }, or null if it is not there or a box header is broken.
 * Shared with the tag reader (library/tags.js)
 */
export async function mp4TopBox(file, type, max) {
  for (let pos = 0, guard = 0; guard < max && pos + 8 <= file.size; guard++) {
    const h = await rd(file, pos, pos + 16); if (h.length < 8) return null;
    let size = be32(h, 0), hdr = 8;
    if (size === 1) { size = be32(h, 8) * 4294967296 + be32(h, 12); hdr = 16; } else if (size === 0) size = file.size - pos;
    if (size < hdr) return null;
    if (tag(h, 4) === type) return { at: pos, s: pos + hdr, e: pos + size };
    pos += size;
  }
  return null;
}

/**
 * The common base of all format readers. Contract (see the top of the file): three fields kind, rate, length, and one method native(from, to);
 * open with X.open(…): returns a reader on success, null when unrecognised / failing its self-check
 */
export class SampleReader {
  /** samples [from, to) of the whole song at the file's own sample rate (zero-padded beyond both ends) → [L, R] */
  async native(_from, _to) { throw new Error(`${this.constructor.name}: native is not implemented`); }
}

/** recognise the format from the start of the file and open the matching reader. decode(bytes, rate) = decode some bytes at this sample rate → [L, R] */
export async function openFormat(file, decode) {
  let head = await rd(file, 0, 16), skip = 0;
  if (head.length < 12) return null;
  // skip a leading ID3v2 tag (some people tag FLAC files with one too)
  skip = id3v2Size(head);
  if (skip) { head = await rd(file, skip, skip + 16); if (head.length < 12) return null; }
  const t0 = tag(head, 0), t8 = tag(head, 8);
  if (!skip && t0 === "RIFF" && t8 === "WAVE") return PcmReader.open(file, false);
  if (!skip && t0 === "FORM" && (t8 === "AIFF" || t8 === "AIFC")) return PcmReader.open(file, true);
  if (t0 === "fLaC") return FlacReader.open(file, skip, decode);
  if (!skip && tag(head, 4) === "ftyp") return Mp4AacReader.open(file, decode);
  if (!skip && t0 === "OggS") return OggReader.open(file, decode);
  return null;
}

// ================================================================ WAV / AIFF: read directly
class PcmReader extends SampleReader {
  /** open: returns this object on success, null if it cannot be opened */
  static async open(file, big) { return new PcmReader()._open(file, big); }
  async _open(file, big) {
    this.file = file;
    const u16 = big ? be16 : le16; const u32 = big ? be32 : le32;
    let pos = 12; this.fmt = null; this.data = null;
    for (let guard = 0; guard < 4096 && pos + 8 <= this.file.size && !(this.fmt && this.data); guard++) {
      const h = await rd(this.file, pos, pos + 8); if (h.length < 8) break;
      const id = tag(h, 0), size = u32(h, 4);
      if (!big && id === "fmt ") {
        const b = await rd(this.file, pos + 8, pos + 8 + Math.min(size, 40)); if (b.length < 16) return null;
        let code = u16(b, 0); if (code === 0xfffe && b.length >= 26) code = u16(b, 24);       // WAVE_FORMAT_EXTENSIBLE: the real format comes later
        if (code !== 1 && code !== 3) return null;                                           // integer PCM and float only
        this.fmt = { ch: u16(b, 2), rate: u32(b, 4), align: u16(b, 12), bits: u16(b, 14), float: code === 3, le: true, u8: true };
      } else if (big && id === "COMM") {
        const b = await rd(this.file, pos + 8, pos + 8 + Math.min(size, 64)); if (b.length < 18) return null;
        const ch = be16(b, 0), bits = be16(b, 6), exp = (((b[8] & 0x7f) << 8) | b[9]) - 16383, rate = Math.round((be32(b, 10) * 4294967296 + be32(b, 14)) * 2 ** (exp - 63));
        const comp = size >= 22 && b.length >= 22 ? tag(b, 18) : "NONE";
        const kind = { NONE: [false, false], twos: [false, false], sowt: [false, true], fl32: [true, false], FL32: [true, false], fl64: [true, false], FL64: [true, false] }[comp];
        if (!kind) return null;
        this.fmt = { ch, rate, bits, align: ch * Math.ceil(bits / 8), float: kind[0], le: kind[1], u8: false };
      } else if (!big && id === "data") this.data = { off: pos + 8, size: size === 0 || size === 0xffffffff ? this.file.size - pos - 8 : Math.min(size, this.file.size - pos - 8) };
      else if (big && id === "SSND") { const b = await rd(this.file, pos + 8, pos + 16); if (b.length < 8) return null; const o = be32(b, 0); this.data = { off: pos + 16 + o, size: Math.min(size - 8 - o, this.file.size - pos - 16 - o) }; }
      pos += 8 + size + (size & 1);
    }
    if (!this.fmt || !this.data || !this.fmt.ch || !this.fmt.align || !(this.fmt.rate >= 4000 && this.fmt.rate <= 384000)) return null;
    this.bytes = this.fmt.align / this.fmt.ch; ({ le: this.le } = this.fmt);
    if (this.bytes !== Math.ceil(this.fmt.bits / 8) || ![1, 2, 3, 4, 8].includes(this.bytes) || (this.fmt.float && this.bytes !== 4 && this.bytes !== 8) || (!this.fmt.float && this.bytes === 8)) return null;
    this.length = Math.floor(this.data.size / this.fmt.align);
    if (!(this.length > 0)) return null;
    this.kind = big ? "aiff" : "wav";
    this.rate = this.fmt.rate;
    // Surround WAV: folded down to stereo as a whole-file decode is (downmixGains in core.js). AIFF numbers its surround channels differently (and tools disagree on it):
    // there, and for channel counts without a known layout, the first two channels are used
    this.mix = big ? null : downmixGains(this.fmt.ch);
    return this;
  }
  one(dv, o) {
    if (this.fmt.float) return this.bytes === 4 ? dv.getFloat32(o, this.le) : dv.getFloat64(o, this.le);
    if (this.bytes === 2) { const v = dv.getInt16(o, this.le); return v < 0 ? v / 32768 : v / 32767; }      // same conversion as Chrome's whole-file decoding (full scale on each of the positive and negative sides)
    if (this.bytes === 3) { const a = dv.getUint8(o), b = dv.getUint8(o + 1), c = dv.getUint8(o + 2); let v = this.le ? a | (b << 8) | (c << 16) : c | (b << 8) | (a << 16); if (v & 0x800000) v -= 0x1000000; return v / 8388608; }
    if (this.bytes === 4) return dv.getInt32(o, this.le) / 2147483648;
    return this.fmt.u8 ? (dv.getUint8(o) - 128) / 128 : dv.getInt8(o) / 128;
  }
  async native(from, to) {
    const out = zeros(to - from), a = Math.max(0, from), b = Math.min(this.length, to);
    if (b <= a) return out;
    const u = await rd(this.file, this.data.off + a * this.fmt.align, this.data.off + b * this.fmt.align), dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
    const n = Math.floor(u.length / this.fmt.align), second = this.fmt.ch > 1 ? this.bytes : 0, mix = this.mix;     // mono: the same on both sides
    if (mix) {
      for (let i = 0, o = 0, at = a - from; i < n; i++, o += this.fmt.align) {
        let l = 0, r = 0;
        for (const [c, g] of mix.left) l += g * this.one(dv, o + c * this.bytes);
        for (const [c, g] of mix.right) r += g * this.one(dv, o + c * this.bytes);
        out[0][at + i] = l; out[1][at + i] = r;
      }
      return out;
    }
    for (let i = 0, o = 0, at = a - from; i < n; i++, o += this.fmt.align) { out[0][at + i] = this.one(dv, o); out[1][at + i] = this.one(dv, o + second); }
    return out;
  }
}

// ================================================================ seeking: "decode from this byte, and the first sample out is which sample of the song"
/**
 * FLAC and OGG both have "variable compression, so a byte position cannot be computed from a sample number": guess a position proportionally, read a small block, recognise the cut points in it (scan),
 * record them (anchors), then narrow in between known cut points. A few rounds get close to the target.
 *   scan(off, size) → Promise<[{ pos, off }…]> (cut points recognised in this block, sorted by position; pos = decoding from off, the first sample is which sample of the song)
 */
export function makeSeeker({ start, end, total, scan, win = 384 << 10, back = 96 << 10 }) {
  const anchors = [{ pos: 0, off: start }];
  const add = (a) => { let i = anchors.length; while (i > 0 && anchors[i - 1].pos > a.pos) i--; if (i > 0 && anchors[i - 1].pos === a.pos) return; anchors.splice(i, 0, a); };
  /** the cut point at or before target and not far from it (no more than win bytes of reading forward) */
  async function before(target) {
    let top = Infinity;                                                             // from this byte up to the next known cut point nothing can be started from (found during this search)
    for (let it = 0; it < 48; it++) {
      let i = anchors.length - 1; while (i > 0 && anchors[i].pos > target) i--;
      const lo = anchors[i], next = anchors[i + 1] || { pos: total, off: end }, hi = next.off > top ? { pos: next.pos, off: top } : next;
      if (hi.off - lo.off <= win || hi.pos <= lo.pos) return lo;
      const guess = Math.floor(lo.off + ((target - lo.pos) / (hi.pos - lo.pos)) * (hi.off - lo.off)) - back;
      if (guess <= lo.off + 1024) {
        // the target is just after lo: scan a block forward from lo. If any cut points found are before target, move forward to them; otherwise use lo
        const got = await scan(lo.off, win);
        const more = got.filter((g) => g.pos > lo.pos); if (!more.length) return lo;
        for (const g of more) add(g);
        if (more[0].pos > target) return lo;
        continue;
      }
      const at = Math.min(guess, Math.max(lo.off + 1, hi.off - win)), got = await scan(at, win);
      for (const g of got) add(g);
      // no cut point between lo and hi in this block (rare: a stretch of damaged data): treat the block as belonging further on and search below it.
      // The lowered bound is kept here, not among the anchors: an anchor at hi's position already exists and a second one would be dropped
      if (!got.some((g) => g.pos > lo.pos && g.pos < hi.pos)) top = at;
    }
    throw new Error("seek failed");
  }
  return { before, add };
}

// ================================================================ FLAC
const CRC8 = (() => { const t = new Uint8Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 7) & 255 : (c << 1) & 255; t[i] = c; } return t; })();
/** whether there is a frame header at position i: yes → { bs (samples in this frame), num (frame or sample number), variable }, no → null */
function flacHeader(u, i) {
  if (u[i] !== 0xff || (u[i + 1] & 0xfe) !== 0xf8 || i + 17 > u.length) return null;
  const variable = u[i + 1] & 1, bsc = u[i + 2] >> 4, src = u[i + 2] & 15, chc = u[i + 3] >> 4, ssc = (u[i + 3] >> 1) & 7;
  if ((u[i + 3] & 1) || bsc === 0 || src === 15 || chc > 10 || ssc === 3 || ssc === 7) return null;
  let p = i + 4, x = u[p++], num;
  if (x < 0x80) num = x;
  else {
    const extra = x >= 0xfe ? 6 : x >= 0xfc ? 5 : x >= 0xf8 ? 4 : x >= 0xf0 ? 3 : x >= 0xe0 ? 2 : x >= 0xc0 ? 1 : -1;
    if (extra < 0) return null;
    num = x & (0x3f >> extra);
    for (let k = 0; k < extra; k++) { const c = u[p++]; if ((c & 0xc0) !== 0x80) return null; num = num * 64 + (c & 0x3f); }
  }
  let bs;
  if (bsc === 1) bs = 192; else if (bsc <= 5) bs = 576 << (bsc - 2); else if (bsc === 6) bs = u[p++] + 1; else if (bsc === 7) { bs = ((u[p] << 8) | u[p + 1]) + 1; p += 2; } else bs = 256 << (bsc - 8);
  if (src === 12) p += 1; else if (src === 13 || src === 14) p += 2;
  let c = 0; for (let k = i; k < p; k++) c = CRC8[c ^ u[k]];
  return c === u[p] ? { bs, num, variable } : null;
}
class FlacReader extends SampleReader {
  /** open: returns this object on success, null if it cannot be opened */
  static async open(file, skip, decode) { return new FlacReader()._open(file, skip, decode); }
  async _open(file, skip, decode) {
    this.file = file;
    this.decode = decode;
    let info = null;
    const pos = await flacBlocks(this.file, skip + 4, 4096, async (type, at) => {      // skip the metadata blocks one by one, keeping STREAMINFO
      if (type === 0) { info = await rd(this.file, at, at + 34); if (info.length < 34) return false; }
    });
    if (pos < 0 || !info) return null;
    this.minB = be16(info, 0); this.maxB = be16(info, 2); this.rate = (info[10] << 12) | (info[11] << 4) | (info[12] >> 4); this.total = (info[13] & 15) * 4294967296 + be32(info, 14);
    if (!(this.total > 0) || !(this.rate >= 4000) || !this.maxB) return null;
    const start = pos; this.end = this.file.size;
    // the file header put before the frames: fLaC + one STREAMINFO block (marked as the last block; total samples 0 = unknown, MD5 cleared, since what is cut out is not the whole song)
    this.prefix = new Uint8Array(42);
    this.prefix.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34]);
    this.prefix.set(info, 8);
    this.prefix[8 + 13] &= 0xf0;
    this.prefix.fill(0, 8 + 14, 8 + 34);
    this.strategy = -1;
    if (this.minB !== this.maxB) { const u = await rd(this.file, start, start + 65536), f = this.frames(u, start); if (!f.length || !f[0].variable) return null; }      // claims a fixed block size but the two numbers differ: sample numbers cannot be computed, so no paging
    this.seek = makeSeeker({ start, end: this.end, total: this.total, scan: (off, size) => this.scan(off, size) });
    this.kind = "flac";
    this.length = this.total;
    return this;
  }
  /** frames in a block of bytes: sample numbers must follow on frame by frame (anything in the data that happens to look like a frame header has the wrong sample number and is skipped naturally) */
  frames(u, base) {
    const cand = [];
    for (let i = 0; i + 17 <= u.length; i++) {
      if (u[i] !== 0xff) continue;
      const h = flacHeader(u, i); if (!h) continue;
      if (this.strategy >= 0 && h.variable !== this.strategy) continue;
      cand.push({ off: base + i, pos: h.variable ? h.num : h.num * this.maxB, bs: h.bs, variable: h.variable });
    }
    const out = [];
    for (let k = 0; k < cand.length; k++) {
      const x = cand[k], last = out[out.length - 1];
      if (last) { if (x.pos === last.pos + last.bs) out.push(x); continue; }
      for (let j = k + 1; j < cand.length && j < k + 64; j++) if (cand[j].pos === x.pos + x.bs && cand[j].variable === x.variable) { out.push(x); break; }
    }
    if (out.length && this.strategy < 0) this.strategy = out[0].variable;
    return out;
  }
  async scan(off, size) { return this.frames(await rd(this.file, off, off + size + 32), off); }
  async native(from, to) {
    const out = zeros(to - from), a = Math.max(0, from), b = Math.min(this.total, to);
    if (b <= a) return out;
    let at = (await this.seek.before(a)).off, first = null, stop = this.end, block = 1 << 20;
    for (let guard = 0; guard < 4096; guard++) {                                 // read forward block by block from the cut point until reaching the frame after b
      const u = await rd(this.file, at, at + block + 32), f = this.frames(u, at), eof = at + u.length >= this.end;
      let done = false;
      for (const x of f) {
        if (x.pos + x.bs <= a) continue;
        if (!first) first = x;
        if (x.pos >= b) { stop = x.off; done = true; break; }
      }
      if (f.length) this.seek.add({ pos: f[f.length - 1].pos, off: f[f.length - 1].off });
      if (done || eof) break;
      if (f.length < 2) { block *= 2; if (block > 64 << 20) throw new Error("flac: no frames"); continue; }
      at = f[f.length - 1].off;                                                   // continue reading from the last recognised frame (it is a complete header; the next round counts from it)
    }
    if (!first) return out;
    const d = await this.decode(cat([this.prefix, await rd(this.file, first.off, stop)]).buffer, this.rate);
    const lo = Math.max(a, first.pos), hi = Math.min(b, first.pos + d[0].length);
    for (let c = 0; c < 2; c++) if (hi > lo) out[c].set(d[c].subarray(lo - first.pos, hi - first.pos), lo - from);
    return out;
  }
}

// ================================================================ shared by lossy formats: decoding from the middle, the first part is inaccurate and must be aligned
/** frames (or packets) into the song at which the alignment is measured: the first that has sound is used, so a song that opens with silence is measured further in */
export const CALIBRATE_AT = [120, 600, 1800, 4000];
/** whether x[from, from + n) has sound to compare (above about −90 dBFS) */
export function hasSignal(x, from, n) {
  let e = 0, k = 0;
  for (let i = from; i < from + n && i < x.length; i += 3) { e += x[i] * x[i]; k++; }
  return k > 0 && e > k * 1e-9;
}
/**
 * Compare "a stretch decoded from the start" with "a stretch decoded from the middle" to find where the first sample lands in the whole song when decoding from unit m.
 * Returns delta (test[i] ↔ ref[at + delta + i]), or null when they do not match. A lossy decoder starting mid-stream should, after its warm-up, be almost the same as decoding from the start
 * (AAC's noise substitution and Opus's state convergence differ a little, so an exact match is not required, only an error much smaller than the signal)
 */
export function alignChunks(ref, test, at, probe, range) {
  const N = 6000, step = 3;
  let best = null, bestErr = Infinity, energy = 0;
  if (!hasSignal(test, probe, N)) return null;                                      // this stretch is silent: it matches at every offset, so nothing can be learned from it
  for (let i = probe; i < probe + N; i += step) energy += test[i] * test[i];
  for (let s = -range; s <= range; s++) {
    const base = at + s;
    if (base + probe < 0 || base + probe + N > ref.length) continue;
    let err = 0;
    for (let i = probe; i < probe + N && err < bestErr; i += step) { const d = test[i] - ref[base + i]; err += d * d; }
    if (err < bestErr) { bestErr = err; best = s; }
  }
  return best != null && bestErr < energy * 0.02 ? best : null;
}

// ================================================================ AAC-LC in m4a / mp4
function kids(u, a, b) {
  const out = [];
  while (a + 8 <= b) {
    let size = be32(u, a), hdr = 8; const type = tag(u, a + 4);
    if (size === 1) { size = be32(u, a + 8) * 4294967296 + be32(u, a + 12); hdr = 16; } else if (size === 0) size = b - a;
    if (size < hdr || a + size > b) break;
    out.push({ type, s: a + hdr, e: a + size });
    a += size;
  }
  return out;
}
const child = (u, box, type) => (box ? kids(u, box.s, box.e).find((k) => k.type === type) : null) || null;
class Mp4AacReader extends SampleReader {
  /** open: returns this object on success, null if it cannot be opened */
  static async open(file, decode) { return new Mp4AacReader()._open(file, decode); }
  async _open(file, decode) {
    this.file = file;
    this.decode = decode;
    const box = await mp4TopBox(this.file, "moov", 4096);
    if (!box || box.e - box.at > 96 << 20) return null;
    const moov = await rd(this.file, box.s, box.e);
    this.u = moov; const root = { s: 0, e: this.u.length }; const mvhd = child(this.u, root, "mvhd");
    const movieScale = mvhd ? be32(this.u, mvhd.s + (this.u[mvhd.s] === 1 ? 20 : 12)) : 0;
    let trak = null;
    for (const t of kids(this.u, 0, this.u.length)) { if (t.type !== "trak") continue; const hd = child(this.u, child(this.u, t, "mdia"), "hdlr"); if (hd && tag(this.u, hd.s + 8) === "soun") { trak = t; break; } }
    if (!trak) return null;
    const mdia = child(this.u, trak, "mdia"); const mdhd = child(this.u, mdia, "mdhd"); const stbl = child(this.u, child(this.u, mdia, "minf"), "stbl");
    const stsd = child(this.u, stbl, "stsd"); const stts = child(this.u, stbl, "stts"); const stsc = child(this.u, stbl, "stsc"); const stsz = child(this.u, stbl, "stsz"); const stco = child(this.u, stbl, "stco"); const co64 = child(this.u, stbl, "co64");
    if (!mdhd || !stsd || !stts || !stsc || !stsz || !(stco || co64)) return null;
    const scale = be32(this.u, mdhd.s + (this.u[mdhd.s] === 1 ? 20 : 12));
    // ---- codec parameters: stsd → mp4a → esds (possibly wrapped in wave) → AudioSpecificConfig
    const entry = kids(this.u, stsd.s + 8, stsd.e)[0];
    if (!entry || entry.type !== "mp4a") return null;
    const ver = be16(this.u, entry.s + 8);
    if (ver > 1) return null;
    const inner = { s: entry.s + 28 + (ver === 1 ? 16 : 0), e: entry.e }; const esds = child(this.u, inner, "esds") || child(this.u, child(this.u, inner, "wave"), "esds");
    if (!esds) return null;
    this.p = esds.s + 4;
    let d = this.desc();
    if (d.t !== 3) return null;
    { const flags = this.u[this.p + 2]; this.p += 3; if (flags & 0x80) this.p += 2; if (flags & 0x40) this.p += 1 + this.u[this.p]; if (flags & 0x20) this.p += 2; }
    d = this.desc();
    if (d.t !== 4) return null;
    const oti = this.u[this.p];
    this.p += 13;
    if (oti !== 0x40 && oti !== 0x67) return null;                                   // 0x40 = MPEG-4 audio, 0x67 = MPEG-2 AAC LC
    d = this.desc();
    if (d.t !== 5 || d.len < 2) return null;
    this.aot = this.u[this.p] >> 3; this.fi = ((this.u[this.p] & 7) << 1) | (this.u[this.p + 1] >> 7); this.cc = (this.u[this.p + 1] >> 3) & 15;
    const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350]; this.rate = RATES[this.fi];
    if (this.aot !== 2 || !this.rate || (this.cc !== 1 && this.cc !== 2)) return null;                   // AAC-LC only, mono / stereo
    // if an "extension" marker follows: see whether it signals SBR (HE-AAC, the sample rate doubles). Some encoders (ffmpeg's own) write this marker in every file, but saying "none"
    if (d.len >= 4 && ((this.u[this.p + 2] << 3) | (this.u[this.p + 3] >> 5)) === 0x2b7 && (d.len < 5 || (this.u[this.p + 4] & 0x80))) return null;
    if (this.rate <= 24000) return null;                                                  // low sample rates are often unmarked HE-AAC: do not risk it
    // ---- frame lengths: all must be 1024 (the last frame may be short)
    { const n = be32(this.u, stts.s + 4); for (let k = 0; k < n; k++) { const cnt = be32(this.u, stts.s + 8 + k * 8), dur = be32(this.u, stts.s + 12 + k * 8); if (dur * this.rate !== 1024 * scale && !(k === n - 1 && cnt === 1)) return null; } }
    // ---- where each frame is in the file and how big
    const uniform = be32(this.u, stsz.s + 4); this.frames = be32(this.u, stsz.s + 8);
    if (this.frames < 400) return null;
    this.sizes = new Uint32Array(this.frames); this.offs = new Float64Array(this.frames);
    for (let i = 0; i < this.frames; i++) this.sizes[i] = uniform || be32(this.u, stsz.s + 12 + i * 4);
    const chunks = be32(this.u, (stco || co64).s + 4); const nsc = be32(this.u, stsc.s + 4);
    for (let c = 0, i = 0, e = 0; c < chunks && i < this.frames; c++) {
      while (e + 1 < nsc && be32(this.u, stsc.s + 8 + (e + 1) * 12) <= c + 1) e++;
      const per = be32(this.u, stsc.s + 12 + e * 12);
      let off = stco ? be32(this.u, stco.s + 8 + c * 4) : be32(this.u, co64.s + 8 + c * 8) * 4294967296 + be32(this.u, co64.s + 12 + c * 8);
      for (let k = 0; k < per && i < this.frames; k++, i++) { this.offs[i] = off; off += this.sizes[i]; }
    }
    // ---- how much to drop at the start (encoder warm-up) and the real length: from the edit list (edts/elst). Without one, count from the start, with the length from the frame count
    this.spf = 1024;
    this.priming = 0; this.length = this.frames * this.spf;
    const elst = child(this.u, child(this.u, trak, "edts"), "elst");
    if (elst) {
      const v1 = this.u[elst.s] === 1, n = be32(this.u, elst.s + 4), w = v1 ? 20 : 12;
      for (let k = 0; k < n; k++) {
        const o = elst.s + 8 + k * w, dur = v1 ? be32(this.u, o) * 4294967296 + be32(this.u, o + 4) : be32(this.u, o);
        const mt = v1 ? (be32(this.u, o + 8) | 0) * 4294967296 + be32(this.u, o + 12) : be32(this.u, o + 4) | 0;
        if (mt < 0) continue;                                                        // empty edits (leading silence): ignored
        this.priming = Math.round((mt * this.rate) / scale);
        if (dur > 0 && movieScale) this.length = Math.min(this.frames * this.spf - this.priming, Math.round((dur * this.rate) / movieScale));
        else this.length = this.frames * this.spf - this.priming;
        break;
      }
    }
    else {
      // no edit list: Apple's encoders (iTunes, afconvert) write these numbers in the iTunSMPB tag (hex words: warm-up, padding at the end, real length)
      const key = [0x69, 0x54, 0x75, 0x6e, 0x53, 0x4d, 0x50, 0x42];
      for (let i = 0; i + 8 < this.u.length; i++) {
        if (this.u[i] !== 0x69 || key.some((c, k) => this.u[i + k] !== c)) continue;
        const txt = String.fromCharCode(...this.u.subarray(i + 8, Math.min(this.u.length, i + 8 + 160))), m = /data.{8}\s*[0-9A-Fa-f]{8}\s+([0-9A-Fa-f]{8})\s+([0-9A-Fa-f]{8})\s+([0-9A-Fa-f]{16})/s.exec(txt);
        if (m) { this.priming = parseInt(m[1], 16); const real = parseInt(m[3], 16); this.length = real > 0 ? Math.min(this.frames * this.spf - this.priming, real) : this.frames * this.spf - this.priming - parseInt(m[2], 16); }
        break;
      }
    }
    // if the container's total duration (mdhd) is shorter than the edit list's, it wins (the edit list's duration is in ms and adds a dozen or so samples)
    { const v1 = this.u[mdhd.s] === 1, dur = v1 ? be32(this.u, mdhd.s + 24) * 4294967296 + be32(this.u, mdhd.s + 28) : be32(this.u, mdhd.s + 16); if (dur > 0 && this.priming > 0) this.length = Math.min(this.length, Math.round((dur * this.rate) / scale) - this.priming); }
    if (!(this.length > 0)) return null;
    // ---- calibration: the first sample decoded from frame m = sample m·1024 + delta of "decoding from frame 0"
    // It is measured where the song has sound: a few seconds in, and further in when that stretch is silent
    this.PRE = 4; this.TAIL = 2; this.delta = null;
    const ref = await this.decode(await this.adts(0, 300), this.rate);
    for (const at of CALIBRATE_AT) {
      const m = at + 40;
      if (at !== CALIBRATE_AT[0] && m + 120 > this.frames) break;
      const test = await this.decode(await this.adts(m - this.PRE, m - this.PRE + 120), this.rate);
      if (!hasSignal(test[0], (this.PRE + 2) * this.spf, 6000)) continue;
      const whole = m + 120 <= 300 ? ref : await this.decode(await this.adts(0, m + 120), this.rate);
      this.delta = alignChunks(whole[0], test[0], (m - this.PRE) * this.spf, (this.PRE + 2) * this.spf, 3 * this.spf);
      break;
    }
    if (this.delta == null) return null;
    // How much this browser's decoder drops at the start by itself: Chrome (ffmpeg) drops none, 300 frames in gives 300×1024 samples out; Safari (the system decoder), seeing ADTS,
    // always drops 2112 first (taking it as Apple's encoder warm-up). What we must drop is the number written in the file, so whatever it already dropped is subtracted back.
    // if the file says less than it drops (files encoded by ffmpeg have only 1024 of warm-up, Safari still drops 2112): the first thousand or so samples (twenty-odd ms) cannot be recovered and are silent
    this.dropped = 300 * this.spf - ref[0].length;
    if (this.dropped < 0 || this.dropped > 4 * this.spf) return null;
    this.shift = this.priming - this.dropped;
    this.kind = "aac";
    return this;
  }
  desc() { const t = this.u[this.p++]; let len = 0; for (let k = 0; k < 4; k++) { const c = this.u[this.p++]; len = (len << 7) | (c & 0x7f); if (!(c & 0x80)) break; } return { t, len }; }
  /** frames [a, b), each wrapped in an ADTS header */
  async adts(a, b) {
    let total = 0; for (let i = a; i < b; i++) total += this.sizes[i] + 7;
    const out = new Uint8Array(total); let at = 0;
    for (let i = a; i < b;) {
      let j = i + 1; while (j < b && this.offs[j] === this.offs[j - 1] + this.sizes[j - 1]) j++;    // read consecutive frames in one go
      const raw = await rd(this.file, this.offs[i], this.offs[j - 1] + this.sizes[j - 1]); let r = 0;
      for (let k = i; k < j; k++) {
        const len = this.sizes[k] + 7;
        out[at] = 0xff; out[at + 1] = 0xf1; out[at + 2] = ((this.aot - 1) << 6) | (this.fi << 2) | (this.cc >> 2); out[at + 3] = ((this.cc & 3) << 6) | (len >> 11);
        out[at + 4] = (len >> 3) & 255; out[at + 5] = ((len & 7) << 5) | 0x1f; out[at + 6] = 0xfc;
        out.set(raw.subarray(r, r + this.sizes[k]), at + 7); at += len; r += this.sizes[k];
      }
      i = j;
    }
    return out.buffer;
  }
  startOf(mf) { return mf === 0 ? 0 : mf * this.spf + this.delta; }
  async native(from, to) {
    const out = zeros(to - from), lo0 = Math.max(0, from), hi0 = Math.min(this.length, to);
    if (hi0 <= lo0) return out;
    const f = lo0 + this.shift, t = hi0 + this.shift;                                        // position on the "decoded from the start" timeline
    // decode a few more frames at the end: what the decoder drops at the start (dropped) shortens the output, so this many more are needed to reach t
    const a = Math.max(0, Math.floor((f - this.delta) / this.spf) - this.PRE), b = Math.min(this.frames, Math.ceil((t - this.delta) / this.spf) + this.TAIL + Math.ceil(this.dropped / this.spf));
    // decoding from the start, and the decoder drops more than the file asks for (shift < 0): put frame 0 in front k extra times as padding, so what it drops is the padding.
    // the padding frames only spoil the first 1024 samples right after them, which fall within the file's own warm-up to be dropped (so at least one frame of warm-up is required)
    const dup = a === 0 && this.shift < 0 && this.priming >= this.spf ? Math.ceil(-this.shift / this.spf) : 0;
    let bytes = await this.adts(a, b);
    if (dup) { const one = new Uint8Array(await this.adts(0, 1)), all = new Uint8Array(one.length * dup + bytes.byteLength); for (let k = 0; k < dup; k++) all.set(one, k * one.length); all.set(new Uint8Array(bytes), one.length * dup); bytes = all.buffer; }
    const dd = await this.decode(bytes, this.rate), t0 = this.startOf(a) - dup * this.spf;
    const lo = Math.max(f, t0), hi = Math.min(t, t0 + dd[0].length - (b < this.frames ? this.TAIL * this.spf : 0));
    for (let c = 0; c < 2; c++) if (hi > lo) out[c].set(dd[c].subarray(lo - t0, hi - t0), lo - this.shift - from);
    return out;
  }
}

// ================================================================ OGG (Vorbis / Opus)
const OGGCRC = (() => { const t = new Uint32Array(256); for (let i = 0; i < 256; i++) { let c = i << 24; for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1; t[i] = c >>> 0; } return t; })();
const oggCrc = (u, a, b) => { let c = 0; for (let i = a; i < b; i++) c = ((c << 8) ^ OGGCRC[((c >>> 24) ^ u[i]) & 255]) >>> 0; return c; };
/** the page at position i: { len, flags, granule (-1 = no packet ends on this page), serial, nseg, ends (packets ended) } or null (not a page / not fully read) */
function oggPage(u, i) {
  if (i + 27 > u.length || u[i] !== 0x4f || u[i + 1] !== 0x67 || u[i + 2] !== 0x67 || u[i + 3] !== 0x53 || u[i + 4] !== 0) return null;
  const nseg = u[i + 26]; if (i + 27 + nseg > u.length) return null;
  let body = 0, ends = 0; for (let k = 0; k < nseg; k++) { const l = u[i + 27 + k]; body += l; if (l < 255) ends++; }
  const lo = le32(u, i + 6), hi = le32(u, i + 10), len = 27 + nseg + body;
  if (i + len > u.length) return null;
  return { len, flags: u[i + 5], granule: lo === 0xffffffff && hi === 0xffffffff ? -1 : hi * 4294967296 + lo, serial: le32(u, i + 14), nseg, ends };
}
/** pack some packets into pages (at most 255 segments per page, at most 255 bytes per segment). flags0 = the first page's flags (2 = start of stream) */
function oggPages(packets, serial, seq, flags0) {
  const segs = [], data = [];
  for (const pk of packets) { let n = pk.length; while (n >= 255) { segs.push(255); n -= 255; } segs.push(n); data.push(pk); }
  const all = cat(data), out = []; let s = 0, at = 0, cont = false, first = true;
  while (s < segs.length) {
    const n = Math.min(255, segs.length - s); let body = 0; for (let k = 0; k < n; k++) body += segs[s + k];
    const pg = new Uint8Array(27 + n + body);
    pg.set([0x4f, 0x67, 0x67, 0x53, 0, (cont ? 1 : 0) | (first ? flags0 : 0)]);
    pg.fill(0, 6, 14);                                                              // header packets: granule 0
    new DataView(pg.buffer).setUint32(14, serial, true); new DataView(pg.buffer).setUint32(18, seq + out.length, true);
    pg[26] = n; for (let k = 0; k < n; k++) pg[27 + k] = segs[s + k];
    pg.set(all.subarray(at, at + body), 27 + n);
    new DataView(pg.buffer).setUint32(22, oggCrc(pg, 0, pg.length), true);
    cont = segs[s + n - 1] === 255; first = false; s += n; at += body; out.push(pg);
  }
  return out;
}
class OggReader extends SampleReader {
  /** open: returns this object on success, null if it cannot be opened */
  static async open(file, decode) { return new OggReader()._open(file, decode); }
  async _open(file, decode) {
    this.file = file;
    this.decode = decode;
    // ---- headers: the first page tells the codec, then the header packets are extracted completely (the comment packet may hold a cover of several MB, so read page by page without assuming they are small)
    let pos = 0; this.serial = -1; let need = 0; let codec = null; this.dataStart = 0;
    const packets = [];
    let cur = [];
    for (let guard = 0; guard < 100000; guard++) {
      const h = await rd(this.file, pos, pos + 27 + 255), pg0 = h.length >= 27 && h[26] !== undefined ? h : null; if (!pg0) return null;
      const need0 = 27 + h[26]; let body = 0; for (let k = 0; k < h[26]; k++) body += h[27 + k];
      const u = await rd(this.file, pos, pos + need0 + body), pg = oggPage(u, 0); if (!pg) return null;
      if (this.serial < 0) { if (!(pg.flags & 2)) return null; this.serial = pg.serial; }
      else if (pg.serial !== this.serial) return null;                                    // more than one stream inside (with video, or several chained songs): no paging
      let o = 27 + pg.nseg;
      for (let k = 0; k < pg.nseg; k++) { const l = u[27 + k]; cur.push(u.subarray(o, o + l)); o += l; if (l < 255) { packets.push(cat(cur)); cur = []; } }
      pos += pg.len;
      if (!codec && packets.length) {
        const p0 = packets[0], s = String.fromCharCode(...p0.subarray(0, 8));
        if (s.startsWith("OpusHead")) { codec = "opus"; need = 2; } else if (p0[0] === 1 && s.slice(1, 7) === "vorbis") { codec = "vorbis"; need = 3; } else return null;
      }
      if (codec && packets.length >= need) { if (cur.length || packets.length > need) return null; this.dataStart = pos; break; }      // the headers should end exactly on a page boundary
      if (pos > 64 << 20) return null;
    }
    const id = packets[0];
    this.rate = undefined; this.preskip = 0; let channels;
    if (codec === "opus") { channels = id[9]; this.preskip = le16(id, 10); this.rate = 48000; if (id[18] !== 0) return null; }                // channel mapping family 0 = mono / stereo
    else { channels = id[11]; this.rate = le32(id, 12); }
    if (channels < 1 || channels > 2 || !(this.rate >= 8000)) return null;
    // No paging for Vorbis on Safari: its decoder drops extra samples from the start of the stream, and how many depends on the file. Tried on three real libvorbis files:
    // one passed the self-check below but was 128 samples off from Safari's own whole-file decode, two failed the self-check. The behaviour is inconsistent, so even one that happens to pass is not trusted. Opus on Safari does not have this problem
    if (codec === "vorbis" && WEBKIT) return null;
    // replace the comment packet with an empty one (the original may be large and would be read again with every cut)
    const te = new TextEncoder(); const comment = codec === "opus" ? cat([te.encode("OpusTags"), new Uint8Array(8)]) : cat([new Uint8Array([3]), te.encode("vorbis"), new Uint8Array(8), new Uint8Array([1])]);
    this.headPages = [...oggPages([id], this.serial, 0, 2), ...oggPages(codec === "opus" ? [comment] : [comment, packets[2]], this.serial, 1, 0)]; this.head = cat(this.headPages);
    // ---- length of the whole song: the granule of the last page
    this.end = this.file.size;
    let total = 0;
    { const from = Math.max(this.dataStart, this.end - (256 << 10)), u = await rd(this.file, from, this.end);
      for (let i = 0; i + 27 <= u.length; i++) { const pg = oggPage(u, i); if (pg && pg.serial === this.serial && pg.granule >= 0 && oggCrc0(u, i, pg)) { total = Math.max(total, pg.granule); i += pg.len - 1; } } }
    this.length = total - this.preskip;
    if (!(this.length > this.rate)) return null;
    this.seek = makeSeeker({ start: this.dataStart, end: this.end, total, scan: (off, size) => this.scan(off, size) });
    this.PRE = Math.round(this.rate * 0.3); this.TAILS = Math.round(this.rate * 0.05);
    // ---- self-check once: the same audio decoded from two different cut points must match (if not, this browser's decoder treats cut streams differently, so no paging)
    { const g = Math.min(total - this.rate, Math.round(total / 2)), n = 6000;
      const A = await this.chunk(g, g + n), B = await this.chunk(g - Math.round(this.rate * 1.7), g + n);
      const a0 = g - A.at, b0 = g - B.at;
      if (a0 < 0 || b0 < 0 || a0 + n > A.ch[0].length || b0 + n > B.ch[0].length) return null;
      let err = 0, en = 0; for (let i = 0; i < n; i++) { const x = A.ch[0][a0 + i], y = B.ch[0][b0 + i]; err += (x - y) * (x - y); en += x * x; }
      if (en > 1e-9 && err > en * 0.02) return null;
      // the block decoded from the very start of the stream must match as well (a decoder that drops a few extra samples at the start of a stream would make aligning by the tail wrong)
      const g2 = Math.min(total - this.rate, Math.round(this.rate * 6)), C = await this.chunk(g2, g2 + n, true), D = await this.chunk(g2, g2 + n);
      if (D.from <= 0) return null;                                                   // no second cut point within six seconds: cannot be checked, no paging
      {
        const c0 = g2 - C.at, d0 = g2 - D.at;
        if (c0 < 0 || d0 < 0 || c0 + n > C.ch[0].length || d0 + n > D.ch[0].length) return null;
        err = 0; en = 0; for (let i = 0; i < n; i++) { const x = C.ch[0][c0 + i], y = D.ch[0][d0 + i]; err += (x - y) * (x - y); en += x * x; }
        if (en > 1e-9 && err > en * 0.02) return null;
      } }
    this.kind = codec;
    return this;
  }
  /** pages in a block of bytes (the checksum must match, so a stray "OggS" in the data is not taken for a page) */
  pagesIn(u, base) {
    const out = [];
    for (let i = 0; i + 27 <= u.length; i++) {
      if (u[i] !== 0x4f || u[i + 1] !== 0x67) continue;
      const pg = oggPage(u, i); if (!pg || pg.serial !== this.serial) continue;
      if (!out.length && !oggCrc0(u, i, pg)) continue;                              // once the first page is recognised, the following pages come one after another and need no further checks
      out.push({ ...pg, off: base + i, u, i }); i += pg.len - 1;
    }
    return out;
  }
  // cut point = where a page ends: decoding from there, "granule samples have already gone by"
  async scan(off, size) { return this.pagesIn(await rd(this.file, off, off + size + 70000), off).filter((p) => p.granule >= 0).map((p) => ({ pos: p.granule, off: p.off + p.len })); }
  /** [g0, g1) on the granule timeline (Opus granules are preskip ahead of PCM positions). Returns { at, ch }: ch starts at granule = at */
  async chunk(g0, g1, fromStart = false) {
    const anchor = fromStart ? { pos: 0, off: this.dataStart } : await this.seek.before(Math.max(0, g0 - this.PRE));
    let at = anchor.off, last = anchor.pos, seq = this.headPages.length, block = 1 << 20;
    const parts = [this.head];
    for (let guard = 0; guard < 4096; guard++) {
      const u = await rd(this.file, at, at + block + 70000), pgs = this.pagesIn(u, at), eof = at + u.length >= this.end;
      let done = false, used = 0;
      for (const p of pgs) {
        const pg = u.slice(p.i, p.i + p.len), dv = new DataView(pg.buffer);
        // clear the "start of stream" flag. The "end of stream" flag stays where the file has it, on the last page of the song (whatever follows it in the file: tags, padding):
        // the last packet is often longer than the real content, and the decoder only trims the excess by granule when it sees this flag
        pg[5] &= 5;
        dv.setUint32(18, seq++, true);
        if (p.granule >= 0) { const g = p.granule - anchor.pos; dv.setUint32(6, g >>> 0, true); dv.setUint32(10, Math.floor(g / 4294967296), true); last = p.granule; }
        dv.setUint32(22, 0, true); dv.setUint32(22, oggCrc(pg, 0, pg.length), true);
        parts.push(pg); used = p.off + p.len;
        if (p.granule >= 0) this.seek.add({ pos: p.granule, off: used });
        if (p.granule >= g1 + this.TAILS) { done = true; break; }
      }
      if (done || eof) break;
      if (!pgs.length) { block *= 2; if (block > 64 << 20) throw new Error("ogg: no pages"); continue; }
      at = used;
    }
    const d = await this.decode(cat(parts).buffer, this.rate);
    // the last decoded sample = the last page's granule (a page records "how many samples up to here"): align from the end
    return { at: last - d[0].length, ch: d, from: anchor.pos };
  }
  async native(from, to) {
    const out = zeros(to - from), a = Math.max(0, from), b = Math.min(this.length, to);
    if (b <= a) return out;
    const c = await this.chunk(a + this.preskip, b + this.preskip), t0 = c.at - this.preskip;         // c.ch[0] is sample t0 on the PCM timeline
    const lo = Math.max(a, t0, c.from === 0 ? 0 : c.from - this.preskip + Math.round(this.PRE / 2)), hi = Math.min(b, t0 + c.ch[0].length);
    for (let k = 0; k < 2; k++) if (hi > lo) out[k].set(c.ch[k].subarray(lo - t0, hi - t0), lo - from);
    return out;
  }
}
/** whether this page's checksum is right (the 4 checksum bytes count as 0 while computing it) */
function oggCrc0(u, i, pg) {
  const want = le32(u, i + 22), tmp = u.slice(i, i + pg.len); tmp[22] = tmp[23] = tmp[24] = tmp[25] = 0;
  return oggCrc(tmp, 0, tmp.length) === want;
}
