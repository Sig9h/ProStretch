// in-page.js — what the end-to-end tests use inside the page (run.mjs has the page import it and attaches it to window.T).
// Test songs are synthesised (clear "tick" beats + a long tone) rather than real music files: deterministic results, the same on every machine.

/** synthesise a 16-bit stereo WAV: a short "tick" every beat (louder on the first beat of a bar) over a long tone. Returns an ArrayBuffer */
export function wav({ sec = 20, bpm = 120, rate = 44100, tone = 220, beatsPerBar = 4, lead = 0, toneAmp = 0.12 } = {}) {
  const n = Math.round(sec * rate), buf = new ArrayBuffer(44 + n * 4), v = new DataView(buf), str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + n * 4, true); str(8, "WAVE"); str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true); str(36, "data"); v.setUint32(40, n * 4, true);
  const beat = (60 / bpm) * rate, clickLen = Math.round(0.03 * rate);
  let seed = 12345; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;      // fixed "noise": the same every time it is synthesised
  for (let i = 0; i < n; i++) {
    const t = i - lead * rate, k = Math.floor(t / beat), into = t - k * beat;
    let x = toneAmp * Math.sin((2 * Math.PI * tone * i) / rate);      // larger toneAmp = a very loud song (for testing loudness levelling)
    if (t >= 0 && into < clickLen) { const env = Math.exp(-into / (0.006 * rate)), acc = k % beatsPerBar === 0 ? 0.85 : 0.6; x += acc * env * (0.6 * Math.sin((2 * Math.PI * 1800 * into) / rate) + 0.4 * rnd()); }
    const s = Math.max(-1, Math.min(1, x)) * 32767;
    v.setInt16(44 + i * 4, s, true); v.setInt16(46 + i * 4, s, true);
  }
  return buf;
}
/** a test file. path = relative path within the folder ("album/song.wav"); without it, a standalone song. The modification time is fixed, so the cache key is the same every time */
export function file(name, opts = {}, path = "") {
  const f = new File([wav(opts)], name, { type: "audio/wav", lastModified: 1700000000000 });
  if (path) Object.defineProperty(f, "webkitRelativePath", { value: path });
  return f;
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** wait until a condition holds */
export async function until(fn, timeout = 8000, what = "") {
  const t0 = performance.now();
  for (;;) { const v = await fn(); if (v) return v; if (performance.now() - t0 > timeout) throw new Error("waited in vain for: " + (what || fn.toString().slice(0, 100))); await sleep(40); }
}
/** load some test songs into the player (through the same entry as "Choose Folder") and wait for the list. specs = [{ name, path?, ...wav parameters }] */
export async function load(specs, { source = "folder", open = false } = {}) {
  const L = window.__player, files = specs.map((s) => file(s.name, s, s.path || ""));
  await L.loadFiles(files, { source, open });
  await until(() => L.lib.tracks.length === specs.length, 8000, "list loaded");
  return L.lib.tracks.map((t) => ({ id: t.id, title: t.title, dir: t.dir }));
}
/** wait until every song is analysed (BPM measured or failed) */
export async function analyzed(timeout = 30000) {
  const L = window.__player;
  await until(() => L.lib.tracks.length > 0 && L.lib.tracks.every((t) => t.status === "done" || t.status === "failed"), timeout, "BPM analysis");
  return L.lib.tracks.map((t) => ({ title: t.title, bpm: t.bpm, status: t.status }));
}
/** find a song by title */
export const track = (title) => window.__player.lib.tracks.find((t) => t.title === title);
/** whether an element is visible now */
export function visible(sel) {
  const el = typeof sel === "string" ? document.querySelector(sel) : sel;
  if (!el || el.hidden) return false;
  const cs = getComputedStyle(el), b = el.getBoundingClientRect();
  return cs.display !== "none" && cs.visibility !== "hidden" && b.width > 0 && b.height > 0;
}
/** parse the header of an exported WAV: { channels, rate, bits, frames, bytes } */
export async function wavInfo(blob) {
  const v = new DataView(await blob.slice(0, 44).arrayBuffer());
  return { channels: v.getUint16(22, true), rate: v.getUint32(24, true), bits: v.getUint16(34, true), frames: v.getUint32(40, true) / (v.getUint16(22, true) * (v.getUint16(34, true) / 8)), bytes: blob.size };
}
if (typeof window !== "undefined") window.T = { wav, file, sleep, until, load, analyzed, track, visible, wavInfo };      // Node imports this file too (12-formats uses wav() to make test files)
