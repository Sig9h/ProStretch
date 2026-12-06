// loudness.js — loudness (ITU-R BS.1770 / EBU R128 integrated loudness, in LUFS) and a per-beat loudness curve
//
// The results have two main uses:
//   · level matching: the gain is the difference between integrated loudness and the target (linear gain 10^((target − loudness)/20));
//   · the shape of the track: the per-beat loudness curve shows where the intro, breaks, peaks and outro are.
// Method (BS.1770-4): K-weighting (high shelf + high-pass, two biquads, coefficients converted for the sample rate as in libebur128) →
// mean square in 400 ms blocks every 100 ms → sum over channels → absolute gate −70 LUFS, relative gate (mean −10 LU) → average.
//
// kWeighting() is ported from ebur128_init_filter in libebur128 (https://github.com/jiixyj/libebur128), used under its licence:
//   Copyright (c) 2011 Jan Kokemüller
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"),
//   to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense,
//   and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
//   IN THE SOFTWARE.

/**
 * Coefficients of the two K-weighting biquads (any sample rate), [b0, b1, b2, a1, a2].
 * Formulas and parameters from libebur128: at 48 kHz they match the coefficients given in BS.1770 to more than 6 decimal places.
 */
export function kWeighting(sampleRate) {
  // stage 1: high shelf (+4 dB, above about 1.7 kHz)
  let f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
  let K = Math.tan((Math.PI * f0) / sampleRate);
  const Vh = Math.pow(10, G / 20), Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q + K * K;
  const shelf = [(Vh + (Vb * K) / Q + K * K) / a0, (2 * (K * K - Vh)) / a0, (Vh - (Vb * K) / Q + K * K) / a0,
                 (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0];
  // stage 2: high-pass (about 38 Hz)
  f0 = 38.13547087602444; Q = 0.5003270373238773;
  K = Math.tan((Math.PI * f0) / sampleRate); a0 = 1 + K / Q + K * K;
  const highpass = [1, -2, 1, (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0];
  return [shelf, highpass];
}

/**
 * Run every channel through the K-weighting and hand each squared sample to add(i, square).
 * Nothing is kept per sample here: what is added up, and how finely, is the caller's choice.
 */
function weightedSquares(channels, sampleRate, add) {
  const n = channels[0].length, stages = kWeighting(sampleRate);
  for (const x of channels) {
    let s1x1 = 0, s1x2 = 0, s1y1 = 0, s1y2 = 0, s2x1 = 0, s2x2 = 0, s2y1 = 0, s2y2 = 0;
    const [b0, b1, b2, a1, a2] = stages[0], [c0, c1, c2, d1, d2] = stages[1];
    for (let i = 0; i < n; i++) {
      const v = x[i];
      const y = b0 * v + b1 * s1x1 + b2 * s1x2 - a1 * s1y1 - a2 * s1y2;
      s1x2 = s1x1; s1x1 = v; s1y2 = s1y1; s1y1 = y;
      const z = c0 * y + c1 * s2x1 + c2 * s2x2 - d1 * s2y1 - d2 * s2y2;
      s2x2 = s2x1; s2x1 = y; s2y2 = s2y1; s2y1 = z;
      add(i, z * z);
    }
  }
}

const toLufs = (meanSquare) => (meanSquare > 0 ? -0.691 + 10 * Math.log10(meanSquare) : -Infinity);

/**
 * @param {Float32Array[]} channels left and right (a mono track can pass one channel; BS.1770 counts mono as one channel)
 * @param {number} sampleRate
 * @param {object} [grid] { bpm, anchor }: if given, also computes per-beat loudness
 * @returns {{ integrated:number, peak:number, beats?:Float32Array }}
 *   integrated  integrated loudness (LUFS; −Infinity when completely silent)
 *   peak        sample peak (linear, not oversampled)
 *   beats       element k = loudness of beat k (from anchor, [anchor + k·beat, anchor + (k+1)·beat)) (LUFS, ungated)
 */
export function measureLoudness(channels, sampleRate, grid = null) {
  const n = channels[0].length;
  let peak = 0;
  for (const x of channels) for (let i = 0; i < n; i++) { const a = x[i] < 0 ? -x[i] : x[i]; if (a > peak) peak = a; }

  // 400 ms blocks, 100 ms hop
  const block = Math.round(0.4 * sampleRate), step = Math.round(0.1 * sampleRate), blocks = [], wantBeats = !!(grid && grid.bpm > 0);
  let prefix = null;
  if (!wantBeats && block === 4 * step) {
    // Integrated loudness alone: the energy is added up per 100 ms as it leaves the filter, and a block is four of those sums.
    // Memory is a few numbers per second of audio (the per-sample sums below take 12 bytes a sample: 160 MB for ten minutes at 22 kHz)
    const sums = new Float64Array(Math.ceil(n / step) + 1);
    weightedSquares(channels, sampleRate, (i, sq) => { sums[(i / step) | 0] += sq; });
    for (let k = 0; (k + 4) * step <= n; k++) blocks.push((sums[k] + sums[k + 1] + sums[k + 2] + sums[k + 3]) / block);
    if (!blocks.length && n) { let all = 0; for (let k = 0; k < sums.length; k++) all += sums[k]; blocks.push(all / n); }
  } else {
    // Per-beat loudness needs the energy between any two samples (and so does a block length that is not four hops): sums up to every sample, O(1) per stretch
    const power = new Float32Array(n);
    weightedSquares(channels, sampleRate, (i, sq) => { power[i] += sq; });
    prefix = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + power[i];
    for (let s = 0; s + block <= n; s += step) blocks.push((prefix[s + block] - prefix[s]) / block);
    if (!blocks.length && n) blocks.push(prefix[n] / n);
  }
  const absolute = blocks.filter((z) => toLufs(z) > -70);
  let integrated = -Infinity;
  if (absolute.length) {
    const relativeGate = toLufs(absolute.reduce((a, b) => a + b, 0) / absolute.length) - 10;
    const gated = absolute.filter((z) => toLufs(z) > relativeGate);
    if (gated.length) integrated = toLufs(gated.reduce((a, b) => a + b, 0) / gated.length);
  }
  const result = { integrated, peak };
  if (wantBeats) {
    const beatLength = (60 * sampleRate) / grid.bpm, anchor = +grid.anchor || 0, count = Math.max(0, Math.floor((n - anchor) / beatLength));
    const beats = new Float32Array(count);
    for (let k = 0; k < count; k++) {
      const a = Math.max(0, Math.round(anchor + k * beatLength)), b = Math.min(n, Math.round(anchor + (k + 1) * beatLength));
      beats[k] = b > a ? toLufs((prefix[b] - prefix[a]) / (b - a)) : -Infinity;
    }
    result.beats = beats;
  }
  return result;
}
