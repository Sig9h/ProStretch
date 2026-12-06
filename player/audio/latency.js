// latency.js — how far a section of audio is shifted after going through the engine (offline rendering).
//
// The engine's output is later than its input (4098 samples, 85 ms at 48 kHz, without pitch change; 70–105 ms with pitch / tempo changes, depending on the parameters, with no closed formula).
// When a whole song goes through the engine it does not matter: everything is equally late. After stem separation it does: if only the vocals' parameters change, the vocals go through the engine while the other stems stay as they are, and the vocals lag behind.
// So for each set of parameters a short probe signal (1.5 s of fluctuating noise) goes through the same engine first, and envelope cross-correlation measures how late it is;
// the real render is shifted earlier by that amount. Each set of parameters is measured once and remembered.
//
//   const delay = engineDelay(render, { sampleRate, tempo, pitchSemitones, formantSemitones, formantEnabled });   // samples
const HOP = 8;                                           // one envelope point every 8 samples (0.18 ms): alignment to this precision is inaudible
const cache = new Map();

function probe(sr, sec) {
  const n = Math.round(sr * sec), x = new Float32Array(n);
  let seed = 12345;
  for (let i = 0; i < n; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const t = i / sr, env = Math.max(0, Math.sin(2 * Math.PI * 4.3 * t)) ** 8 * (0.35 + 0.65 * Math.sin(2 * Math.PI * 0.9 * t + 0.4) ** 2);
    x[i] = (seed / 4294967296 * 2 - 1) * env * 0.5;
  }
  return x;
}
function envelope(y, hop = HOP) {
  const e = new Float32Array(Math.floor(y.length / hop));
  for (let k = 0; k < e.length; k++) { let s = 0; for (let i = k * hop, end = i + hop; i < end; i++) s += y[i] * y[i]; e[k] = Math.sqrt(s / hop); }
  return e;
}

/**
 * @param render (channels, options) => channels: renderOffline from engine/index.js
 * @returns how many samples late the output starts
 */
export function engineDelay(render, { sampleRate, tempo = 1, pitchSemitones = 0, formantSemitones = 0, formantEnabled = false }) {
  const key = `${sampleRate}|${tempo}|${pitchSemitones}|${formantEnabled ? formantSemitones : "-"}`;
  if (cache.has(key)) return cache.get(key);
  const x = probe(sampleRate, 1.5 * Math.max(1, tempo));       // faster output is shorter: stretch the probe proportionally so the output is always 1.5 s
  const out = render([x], { sampleRate, tempo, pitchSemitones, formantSemitones, formantPreserve: false, formantStrength: 1, formantEnabled })[0];
  // what it should look like: the input envelope stretched by the tempo (output point k matches input point k × tempo)
  const ex = envelope(x), eo = envelope(out), want = new Float32Array(eo.length);
  for (let k = 0; k < want.length; k++) { const p = k * tempo, i = Math.floor(p), f = p - i; want[k] = (ex[i] || 0) * (1 - f) + (ex[i + 1] || 0) * f; }
  const max = Math.round(sampleRate * 0.25 / HOP);          // search up to 250 ms late
  let best = -Infinity, at = 0;
  for (let d = 0; d <= max; d++) { let s = 0; for (let k = 0, end = want.length - max; k < end; k++) s += want[k] * eo[k + d]; if (s > best) { best = s; at = d; } }
  const delay = at * HOP;
  cache.set(key, delay);
  return delay;
}
