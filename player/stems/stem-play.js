// stem-play.js — the playback source for "formant on vocals only" (advanced mode): attaches the stored vocal stem to the song playing,
// handing the playback thread 4 channels [rest L, rest R, vocals L, vocals R] (rest = original − vocals). On seeing 4 channels the render thread uses two engines:
// tempo and pitch change together, the formant applies only to the vocals (see createDual in audio/render-worker.js).
//
// The vocals are stored at the model's sample rate (44.1 kHz) and played at the sound card's: resampling uses the same windowed-sinc table as section decoding
// (chunked.js / the native ProStretchPcm), so in the app "this page of the original" and "this page of the vocals" come from the same filter, and subtracting the vocals leaves nothing behind.
import { sincTable, resampleInto, TAPS } from "../audio/chunked.js";
import { stemUnit } from "./stems.js";

/**
 * reader for the vocal stem. read(n0, n1) → [L, R] (samples [n0, n1) at the playback sample rate, zero beyond the end)
 * @param {import("./stems.js").Stems} stems
 */
export async function openVocals(stems, key, outRate) {
  const inf = await stems.info(key);
  const at = inf ? inf.stems.indexOf("vocals") : -1;
  if (at < 0) return null;
  const d = await stems.db(), unit = stemUnit(inf), ns = inf.stems.length, q = inf.sampleRate / outRate, half = TAPS / 2;
  const table = Math.abs(q - 1) < 1e-9 ? null : sincTable(Math.min(1, 1 / q) * 0.94);
  const cache = new Map();                                    // block number → [L, R] (float); only the dozen or so most recently used are kept
  async function block(k) {
    if (k < 0 || k >= inf.blocks) return null;
    let b = cache.get(k);
    if (b) { cache.delete(k); cache.set(k, b); return b; }
    const pcm = await new Promise((res, rej) => { const r = d.transaction("pcm", "readonly").objectStore("pcm").get([key, k]); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    if (!pcm) return null;
    const count = pcm.length / (ns * 2), l = new Float32Array(count), r = new Float32Array(count), o = at * 2 * count;
    for (let i = 0; i < count; i++) { l[i] = pcm[o + i] * unit; r[i] = pcm[o + count + i] * unit; }
    b = [l, r]; cache.set(k, b);
    if (cache.size > 16) cache.delete(cache.keys().next().value);
    return b;
  }
  /** samples [s0, s1) at the model's sample rate */
  async function native(s0, s1) {
    const n = Math.max(0, s1 - s0), out = [new Float32Array(n), new Float32Array(n)];
    for (let k = Math.max(0, Math.floor(s0 / inf.block)); k * inf.block < s1 && k < inf.blocks; k++) {
      const b = await block(k); if (!b) continue;
      const base = k * inf.block, a = Math.max(s0, base), e = Math.min(s1, base + b[0].length);
      if (e > a) { out[0].set(b[0].subarray(a - base, e - base), a - s0); out[1].set(b[1].subarray(a - base, e - base), a - s0); }
    }
    return out;
  }
  return {
    length: Math.floor(inf.length / q),
    async read(n0, n1) {
      const n = Math.max(0, n1 - n0);
      if (!table) return native(n0, n1);
      const s0 = Math.floor(n0 * q) - half, s1 = Math.ceil(n1 * q) + half + 1, src = await native(s0, s1), out = [new Float32Array(n), new Float32Array(n)];
      resampleInto(out, src, s0, n0, 0, n, q, table);
      return out;
    },
  };
}

/** a fully decoded song → 4 channels [rest L, rest R, vocals L, vocals R] */
export async function withVocalsWhole(channels, vocals) {
  const n = channels[0].length, l = channels[0], r = channels[1] || channels[0], [vl, vr] = await vocals.read(0, n);
  const rl = new Float32Array(n), rr = new Float32Array(n);
  for (let i = 0; i < n; i++) { rl[i] = l[i] - vl[i]; rr[i] = r[i] - vr[i]; }
  return [rl, rr, vl, vr];
}

/** a paged source (native section decoding, very long MP3s) → a source with 4 channels per page */
export function withVocalsPaged(src, vocals, pageSize) {
  return { ...src, channels: 4, getPage: async (i) => {
    const pg = await src.getPage(i), l = pg[0], r = pg[1] || pg[0], n = l.length, [vl, vr] = await vocals.read(i * pageSize, i * pageSize + n);
    const rl = new Float32Array(n), rr = new Float32Array(n);
    for (let k = 0; k < n; k++) { rl[k] = l[k] - vl[k]; rr[k] = r[k] - vr[k]; }
    return [rl, rr, vl, vr];
  } };
}
