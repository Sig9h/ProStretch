// tags.js — reads song title, artist and cover: MP3 ID3v2 (2.2 / 2.3 / 2.4), FLAC Vorbis comments and PICTURE blocks,
// M4A / MP4 iTunes metadata (moov/udta/meta/ilst). Without a title it guesses from the file name ("Artist - Title").
// Only reads the parts of the file it needs (File.slice), never the whole song into memory.
//
//   const { title, artist, cover } = await readMeta(file);   // cover: Blob or null

import { flacBlocks, mp4TopBox } from "../audio/chunk-formats.js";

const MAX_TAG = 16 << 20;        // read at most 16 MB of tags (enough for large covers)

const latin1 = new TextDecoder("latin1"), utf8 = new TextDecoder("utf-8");
const bytesOf = async (file, start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer());

export async function readMeta(file) {
  const guess = guessFromName(file.name);
  let tags = {};
  try {
    const head = await bytesOf(file, 0, 16);
    if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) tags = await id3(file, head);
    else if (head[0] === 0x66 && head[1] === 0x4c && head[2] === 0x61 && head[3] === 0x43) tags = await flac(file);
    else if (String.fromCharCode(head[4], head[5], head[6], head[7]) === "ftyp") tags = await mp4(file);
  } catch { /* broken tag: treat as absent */ }
  // some download tools write the file name (with .mp3) straight into the title tag
  const title = (tags.title || "").replace(/\.(mp3|m4a|flac|wav|ogg|opus|aac|aiff?)$/i, "").trim();
  return { title: title || guess.title, artist: tags.artist || guess.artist, cover: tags.cover || null, bpm: tagBpm(tags.bpm) };
}
/** BPM written in a tag ("128", "128.00", "128 BPM"…) → number; anything unlike a BPM (0, empty, absurd values) → null */
export function tagBpm(v) {
  const x = typeof v === "number" ? v : parseFloat(String(v ?? "").replace(",", "."));
  return Number.isFinite(x) && x >= 30 && x <= 300 ? Math.round(x * 100) / 100 : null;
}

// what reads as words in square brackets at the end of a file name ("[Extended]", "[REMASTERED]", "[Bonus-Track]") is part of the title, not a video id
const BRACKET_WORDS = /^(?:[A-Z]?[a-z]+|[A-Z]+)(?:[-_](?:[A-Z]?[a-z]+|[A-Z]+))*$/;
export function guessFromName(name) {
  const AUDIO_EXT = /\.(mp3|m4a|flac|wav|ogg|opus|aac|aiff?|webm)$/i;
  // strip the extension and a trailing video id in square brackets (6 or more id characters that are not plain words); strip once more for double extensions like "xxx.mp3 [id].mp3"
  const base = name.replace(/\.[^.]+$/, "").replace(/\s*\[([\w-]{6,})\]\s*$/, (all, id) => (BRACKET_WORDS.test(id) ? all : "")).replace(AUDIO_EXT, "").replace(/_/g, " ").trim();
  const m = base.match(/^(.+?)\s+-\s+(.+)$/);
  return m ? { artist: m[1].trim(), title: m[2].trim() } : { artist: "", title: base };
}

// ---------------------------------------------------------------- ID3v2
const syncsafe = (b, i) => ((b[i] & 0x7f) << 21) | ((b[i + 1] & 0x7f) << 14) | ((b[i + 2] & 0x7f) << 7) | (b[i + 3] & 0x7f);
const be32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;

async function id3(file, head) {
  const version = head[3], flags = head[5], size = syncsafe(head, 6);
  const b = await bytesOf(file, 0, Math.min(10 + size, MAX_TAG));
  const unsync = flags & 0x80, out = {};
  let p = 10;
  if (flags & 0x40 && version >= 3) p += version === 4 ? syncsafe(b, 10) : be32(b, 10) + 4;   // extended header
  const end = Math.min(b.length, 10 + size), hl = version === 2 ? 6 : 10;
  while (p + hl <= end) {
    const id = version === 2 ? String.fromCharCode(b[p], b[p + 1], b[p + 2]) : String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
    if (!/^[A-Z0-9]{3,4}$/.test(id)) break;
    const len = version === 2 ? (b[p + 3] << 16) | (b[p + 4] << 8) | b[p + 5] : version === 4 ? syncsafe(b, p + 4) : be32(b, p + 4);
    if (len <= 0 || p + hl + len > end) break;
    let body = b.subarray(p + hl, p + hl + len);
    if ((version === 4 && (b[p + 9] & 0x02)) || (unsync && version < 4)) body = deunsync(body);
    if (version === 4 && (b[p + 9] & 0x01)) body = body.subarray(4);                 // data length indicator
    if (id === "TIT2" || id === "TT2") out.title ||= text(body);
    else if (id === "TPE1" || id === "TP1") out.artist ||= text(body);
    else if (id === "TBPM" || id === "TBP") out.bpm ||= text(body);
    else if ((id === "APIC" || id === "PIC") && !out.cover) out.cover = picture(body, version);
    p += hl + len;
  }
  return out;
}
function deunsync(b) {
  const out = new Uint8Array(b.length); let n = 0;
  for (let i = 0; i < b.length; i++) { out[n++] = b[i]; if (b[i] === 0xff && b[i + 1] === 0) i++; }
  return out.subarray(0, n);
}
/** which decoder an ID3 text needs. Encoding 1 is UTF-16 with a byte-order mark: FE FF = big-endian, otherwise little-endian (the decoder then drops the mark itself) */
const decoderFor = (enc, b) => new TextDecoder(enc === 1 ? (b[0] === 0xfe && b[1] === 0xff ? "utf-16be" : "utf-16le") : enc === 2 ? "utf-16be" : enc === 3 ? "utf-8" : "latin1");
function text(bytes) {
  const body = bytes.subarray(1);
  return decoderFor(bytes[0], body).decode(body).replace(/\0+$/g, "").split("\0")[0].trim();
}
/** a zero-terminated string in encoding enc starts at p; returns the position after its end */
function skipString(b, p, enc) {
  if (enc === 1 || enc === 2) { while (p + 1 < b.length && (b[p] || b[p + 1])) p += 2; return p + 2; }
  while (p < b.length && b[p]) p++;
  return p + 1;
}
function picture(b, version) {
  const enc = b[0];
  let p = 1, mime;
  if (version === 2) { const fmt = latin1.decode(b.subarray(1, 4)).toLowerCase(); mime = fmt === "png" ? "image/png" : "image/jpeg"; p = 4; }
  else { const q = skipString(b, p, 0); mime = latin1.decode(b.subarray(p, q - 1)).toLowerCase() || "image/jpeg"; p = q; }
  p += 1;                                                // picture type
  p = skipString(b, p, enc);                             // description
  return imageBlob(b.subarray(p), mime);
}

// ---------------------------------------------------------------- FLAC
async function flac(file) {
  const out = {};
  await flacBlocks(file, 4, 64, async (type, at, len) => {
    if (type === 4 || (type === 6 && !out.cover)) {
      const b = await bytesOf(file, at, at + Math.min(len, MAX_TAG));
      if (type === 4) vorbis(b, out);
      else out.cover = flacPicture(b);
    }
  });
  return out;
}
function vorbis(b, out) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let q = 4 + v.getUint32(0, true); const count = v.getUint32(q, true); q += 4;
  for (let i = 0; i < count && q + 4 <= v.byteLength; i++) {
    const l = v.getUint32(q, true); q += 4;
    const s = utf8.decode(b.subarray(q, Math.min(q + l, b.length))); q += l;
    const eq = s.indexOf("="), k = s.slice(0, eq).toUpperCase(), val = s.slice(eq + 1).trim();
    if (k === "TITLE") out.title ||= val;
    if (k === "ARTIST") out.artist ||= val;
    if (k === "BPM" || k === "TEMPO" || k === "TBPM") out.bpm ||= val;
  }
}
function flacPicture(b) {
  let p = 4;
  const ml = be32(b, p); p += 4;
  const mime = latin1.decode(b.subarray(p, p + ml)); p += ml;
  const dl = be32(b, p); p += 4 + dl + 16;               // description + width, height, colour depth, number of colours
  const len = be32(b, p); p += 4;
  return imageBlob(b.subarray(p, p + len), mime);
}

// ---------------------------------------------------------------- MP4 / M4A
async function mp4(file) {
  // find moov at the top level (it may be at the end of the file)
  const box = await mp4TopBox(file, "moov", 64);
  if (!box) return {};
  const moov = await bytesOf(file, box.s, Math.min(box.e, box.at + MAX_TAG));
  const ilst = path(moov, ["udta", "meta", "ilst"]);
  if (!ilst) return {};
  const out = {};
  for (const [type, body] of boxes(ilst)) {
    const data = boxes(body).find(([t]) => t === "data");
    if (!data) continue;
    const kind = be32(data[1], 0), payload = data[1].subarray(8);
    if (type === "©nam") out.title = utf8.decode(payload);
    else if (type === "©ART") out.artist = utf8.decode(payload);
    else if (type === "tmpo" && payload.length >= 2) out.bpm = (payload[0] << 8) | payload[1];                 // 16-bit integer
    else if (type === "covr" && !out.cover) out.cover = imageBlob(payload, kind === 14 ? "image/png" : "image/jpeg");
  }
  return out;
}
/** child boxes in a piece of data: [type, content] */
function boxes(b) {
  const out = [];
  for (let p = 0; p + 8 <= b.length;) {
    const size = be32(b, p);
    if (size < 8 || p + size > b.length) break;
    out.push([latin1.decode(b.subarray(p + 4, p + 8)), b.subarray(p + 8, p + size)]);
    p += size;
  }
  return out;
}
function path(b, names) {
  for (const name of names) {
    const hit = boxes(b).find(([t]) => t === name);
    if (!hit) return null;
    b = name === "meta" ? hit[1].subarray(4) : hit[1];     // meta is a full box: skip version and flags first
  }
  return b;
}

function imageBlob(bytes, mime) {
  if (!bytes || bytes.length < 32) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50) mime = "image/png";
  else if (bytes[0] === 0xff && bytes[1] === 0xd8) mime = "image/jpeg";
  return new Blob([bytes.slice()], { type: mime || "image/jpeg" });
}

/** shrink into a thumbnail (for the list), returns a data URL; null on failure */
export async function thumbnail(blob, size = 96) {
  try {
    const bmp = await createImageBitmap(blob);
    const s = Math.min(bmp.width, bmp.height), canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    canvas.getContext("2d").drawImage(bmp, (bmp.width - s) / 2, (bmp.height - s) / 2, s, s, 0, 0, size, size);
    bmp.close && bmp.close();
    return canvas.toDataURL("image/jpeg", 0.8);
  } catch { return null; }
}
