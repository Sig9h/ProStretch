// beatmap.js — tracks with a changing tempo (live bands, old recordings without a click track): find where every beat is
//
// The constant-tempo grid (beat-detect.js) is "the best single line for the whole track". Live performances drift slowly; a straight grid lines up in the middle,
// but can be tens of ms or even a whole beat off at either end. This finds beats by dynamic programming (the method of Ellis 2007, written from the published paper):
//   on the whole track's onset envelope, find a sequence of beats maximising "sum of onset strengths at the beats − penalty for spacing that deviates from the target period".
//   The target period comes from the straight grid; the penalty is log(spacing / period)², so the tempo can drift slowly but never jumps to half or double.
//   The onset envelope is the full band plus the low (kick) one: beats usually have a kick and off-beat hats do not, so it does not lock onto the off-beat.
// Compared with the straight grid: if the smoothed deviation stays within 30 ms over the whole track, or it explains the beats no better than the straight grid (onset strength at the beats less than 15% higher),
// it is treated as constant tempo (variable = false; the straight grid is more stable, and tracks made in a DAW have a constant tempo anyway);
// otherwise the position of every beat is returned (numbered like the straight grid: beats[k] is beat k) for BeatGrid's per-beat grid.
// There is a fixed offset between onset frame times and the straight grid's anchor (the half-height point of the high-band onset); it is removed using the median over "the beats close to the straight grid".

const TIGHTNESS = 400;                 // penalty factor for spacing deviating from the period (larger = closer to constant tempo)
const DRIFT_SECONDS = 0.03;            // only counts as a changing tempo if it deviates from the straight grid by more than this
const MAP_BETTER = 1.15;               // the per-beat grid's onset strength at the beats must be this much higher than the straight grid's to switch to it
                                       // (on 43 real songs, tracks made in a DAW all score 1.00–1.14; a live-drum recording 1.37)
const DEFAULT_BIAS = -0.012;           // onset frames are about 12 ms earlier than the true beat (−7..−17 ms on real songs); used when too few beats line up with the straight grid

/**
 * @param {object} env  the result of onsetEnvelope
 * @param {{ bpm, anchor }} grid  the straight grid
 * @param {number} sampleRate
 * @returns {{ beats: Float64Array|null, variable, drift (seconds) }}  beats[k] = position of beat k (samples), k numbered like the straight grid
 */
export function trackBeats(env, grid, sampleRate) {
  const { onset, low, hop, frame, decimation, length } = env, n = onset.length;
  const L = (60 * sampleRate) / grid.bpm, tau = L / decimation / hop;          // period (frames)
  if (n < 8 * tau) return { beats: null, variable: false, drift: 0 };
  const timeOf = (f) => (f * hop + frame / 2) * decimation;
  // onset strength: full band + low band, each divided by its own standard deviation
  const sd = (a) => { let s = 0, q = 0; for (const v of a) { s += v; q += v * v; } const m = s / a.length; return Math.sqrt(Math.max(1e-12, q / a.length - m * m)); };
  const so = sd(onset), sl = sd(low), O = new Float64Array(n);
  for (let f = 0; f < n; f++) O[f] = onset[f] / so + low[f] / sl;
  // dynamic programming: C[f] = O[f] + max_p (C[p] − TIGHTNESS·log²((f − p) / tau)), p ∈ [f − 2τ, f − τ/2]
  const C = new Float64Array(n), from = new Int32Array(n).fill(-1);
  const lo = Math.max(1, Math.round(tau / 2)), hi = Math.round(2 * tau);
  const penalty = new Float64Array(hi + 1);
  for (let d = lo; d <= hi; d++) penalty[d] = TIGHTNESS * Math.log(d / tau) ** 2;
  for (let f = 0; f < n; f++) {
    let best = 0, arg = -1;
    for (let d = lo; d <= hi && d <= f; d++) { const v = C[f - d] - penalty[d]; if (v > best) { best = v; arg = f - d; } }
    C[f] = O[f] + best; from[f] = arg;
  }
  // trace back from the highest-scoring frame in the last period
  let end = n - 1;
  for (let f = Math.max(0, n - Math.round(tau)); f < n; f++) if (C[f] > C[end]) end = f;
  const path = [];
  for (let f = end; f >= 0; f = from[f]) path.push(f);
  path.reverse();
  if (path.length < 16) return { beats: null, variable: false, drift: 0 };
  // switch to the straight grid's numbering: which straight-grid beat the first found beat is (the nearest), then count on beat by beat
  // parabolic interpolation to sub-frame precision (a frame is about 10 ms)
  const times = path.map((f) => {
    if (f <= 0 || f >= n - 1) return timeOf(f);
    const a = O[f - 1], b = O[f], c = O[f + 1], den = a - 2 * b + c;
    return timeOf(f + (den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0));
  });
  const firstIndex = Math.round((times[0] - grid.anchor) / L);
  // fixed offset: the median of the beats within 0.1 beat of the straight grid
  const diffs = times.map((t, i) => t - (grid.anchor + (firstIndex + i) * L));
  const closeDiffs = diffs.filter((d) => Math.abs(d) < 0.1 * L);
  const bias = closeDiffs.length >= 16 ? median(closeDiffs) : DEFAULT_BIAS * sampleRate;
  const offset = firstIndex;                      // beats[k − offset] is beat k
  // drift: the largest swing of the deviation after a 16-beat median smoothing (single beats locking to the off-beat or wandering in quiet sections do not count)
  const smooth = diffs.map((_, i) => median(diffs.slice(Math.max(0, i - 8), i + 8)) - bias);
  const center = median(smooth);
  const drift = Math.max(...smooth.map((d) => Math.abs(d - center))) / sampleRate;
  // it must also explain the beats better than the straight grid: the per-beat grid's average onset strength near the beats must be more than 15% higher
  const strengthAt = (t) => { const c = Math.round((t / decimation - frame / 2) / hop); let m = 0; for (let f = Math.max(0, c - 2); f <= Math.min(n - 1, c + 2); f++) m = Math.max(m, O[f]); return m; };
  let constScore = 0, constN = 0;
  for (let t = grid.anchor; t < length; t += L) { constScore += strengthAt(t + bias); constN++; }
  const mapScore = times.reduce((a, t) => a + strengthAt(t), 0) / times.length;
  const better = mapScore > MAP_BETTER * (constScore / Math.max(1, constN));
  if (!(drift > DRIFT_SECONDS) || !better || offset < 0) return { beats: null, variable: false, drift };
  // numbering starts at 0: missing beats at the front (straight-grid beats 0..offset−1) are filled backwards with the first spacing
  const first = times[0] - bias, step = times[1] - times[0];
  const beats = new Float64Array(offset + times.length);
  for (let k = 0; k < offset; k++) beats[k] = first - (offset - k) * step;
  for (let i = 0; i < times.length; i++) beats[offset + i] = times[i] - bias;
  if (beats[0] > length) return { beats: null, variable: false, drift };
  return { beats, variable: true, drift };
}

function median(values) {
  if (!values.length) return 0;
  const s = Float64Array.from(values).sort(), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
