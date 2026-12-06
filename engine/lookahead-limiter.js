// lookahead-limiter.js — look-ahead peak limiter
//
// Why not a per-sample tanh: per-sample saturation adds high harmonics every time a peak passes (it sounds "sharp / crackly"),
// and it is really a waveshaper, not a limiter.
//
// Method (the limiter model of Giannoulis et al. 2012; attack smoothing via "peak hold + moving average", as common look-ahead limiters do):
// 1. Look-ahead: delay the signal by L samples so peaks are seen in advance
// 2. Gain each sample needs: g_t = min(1, thr/|x|)
// 3. Peak hold: the minimum over the last L+1 samples (monotonic queue, O(1) amortised)
// 4. Attack smoothing: average the held gain over the last L samples; the gain ramps down linearly over L samples and arrives exactly at the peak
// 5. Release: return to 1 with the release time constant (it can only be lower than step 4's value, never higher, so the peak guarantee holds)
// 6. Output = signal delayed by L × gain
//
// Output peaks are strictly ≤ thr; no clipping.
// Step 4 must not "drop instantly": if the gain jumps down within one sample, a low-frequency waveform gets a corner at that point,
// every gain reduction becomes a broadband click, and with heavy limiting (loud masters, higher peaks after pitch shifting) the clicks add up to distortion.
// The queue and delay lines are fixed-size typed arrays: no allocation on the audio thread (a small array per sample would be over 100,000 a second at 96 kHz and trigger garbage collection).

// The two settings in use, each written once here for every place that builds that limiter:
//   ENGINE_LIMIT  right after the engine (and the compressor): playback (audio/stretch-worklet.js) and export run the same one
//   OUT_LIMIT     the last stage, after everything added to the engine's sound (equalizer, balance, metronome clicks), which can go over the ceiling again
export const ENGINE_LIMIT = Object.freeze({ threshold: 0.95, lookaheadMs: 5, releaseMs: 120 });
export const OUT_LIMIT = Object.freeze({ threshold: 0.95, lookaheadMs: 3, releaseMs: 80 });

export class LookaheadLimiter {
  /** @param {object} [o] { threshold (linear peak ceiling), lookaheadMs, releaseMs }; ENGINE_LIMIT when left out */
  constructor(sampleRate, { threshold = ENGINE_LIMIT.threshold, lookaheadMs = ENGINE_LIMIT.lookaheadMs, releaseMs = ENGINE_LIMIT.releaseMs } = {}) {
    this.sr = sampleRate;
    this.thr = threshold;
    this.L = Math.max(1, Math.round((sampleRate * lookaheadMs) / 1000));
    this.relCoef = 1 - Math.exp(-1 / ((sampleRate * releaseMs) / 1000));
    this.reset();
  }

  reset() {
    const L = this.L, H = L + 1;
    this.delay = [];                         // per-channel delay lines (created on the first process() by channel count)
    this.dpos = 0;
    this.qIdx = new Float64Array(H + 1); this.qVal = new Float32Array(H + 1);    // monotonic queue (ring): sample index, gain
    this.qHead = 0; this.qLen = 0;
    this.box = new Float32Array(L).fill(1); this.boxPos = 0; this.boxSum = L;   // step 4's moving average
    this.env = 1;                            // current gain
    this.n = 0;
    this.minGain = 1;                        // the deepest gain reduction since takeMinGain() last read it (for debug info)
  }
  /** The lowest the gain has gone since last asked (1 = no limiting); resets after reading */
  takeMinGain() { const g = this.minGain; this.minGain = 1; return g; }

  /** Process multichannel Float32Array[] in place */
  process(chans) {
    const nc = chans.length, n = chans[0].length;
    if (this.delay.length !== nc) { this.delay = []; for (let c = 0; c < nc; c++) this.delay.push(new Float32Array(this.L)); this.dpos = 0; }
    const L = this.L, H = L + 1, thr = this.thr, cap = this.qIdx.length, qIdx = this.qIdx, qVal = this.qVal, box = this.box, rel = this.relCoef;
    let head = this.qHead, len = this.qLen, boxPos = this.boxPos, boxSum = this.boxSum, env = this.env, idx = this.n, minG = this.minGain, dpos = this.dpos;
    for (let i = 0; i < n; i++) {
      let pk = 0;
      for (let c = 0; c < nc; c++) { const v = chans[c][i], a = v < 0 ? -v : v; if (a > pk) pk = a; }
      const gt = pk > thr ? thr / pk : 1;
      // peak hold: entries at the back that are larger can never be the minimum again
      while (len > 0 && qVal[(head + len - 1) % cap] >= gt) len--;
      const tail = (head + len) % cap; qIdx[tail] = idx; qVal[tail] = gt; len++;
      while (qIdx[head] <= idx - H) { head = (head + 1) % cap; len--; }
      const hold = qVal[head];
      // moving average (re-summed from scratch every 8192 samples so floating-point error does not accumulate)
      boxSum += hold - box[boxPos]; box[boxPos] = hold; boxPos = boxPos + 1 === L ? 0 : boxPos + 1;
      if ((idx & 8191) === 0) { let s = 0; for (let k = 0; k < L; k++) s += box[k]; boxSum = s; }
      const target = boxSum / L;
      env = target < env ? target : env + (target - env) * rel;
      if (env < minG) minG = env;
      for (let c = 0; c < nc; c++) { const d = this.delay[c], old = d[dpos]; d[dpos] = chans[c][i]; chans[c][i] = old * env; }
      dpos = dpos + 1 === L ? 0 : dpos + 1;
      idx++;
    }
    this.qHead = head; this.qLen = len; this.boxPos = boxPos; this.boxSum = boxSum; this.env = env; this.n = idx; this.minGain = minG; this.dpos = dpos;
    return chans;
  }
}

/**
 * Offline: run a whole buffer through the limiter and compensate the look-ahead delay (output aligned with input, same length, the tail flushed out too).
 * Modifies chans in place; returns the lowest gain reached in this buffer.
 */
export function limitAligned(chans, sampleRate, opts) {
  const lim = new LookaheadLimiter(sampleRate, opts), L = lim.L, n = chans[0].length;
  lim.process(chans);
  const tail = lim.process(chans.map(() => new Float32Array(L)));      // feed L more zeros to flush the last L samples still in the delay line
  if (n > L) for (let c = 0; c < chans.length; c++) { chans[c].copyWithin(0, L); chans[c].set(tail[c], n - L); }
  else for (let c = 0; c < chans.length; c++) { const all = new Float32Array(n + L); all.set(chans[c]); all.set(tail[c], n); chans[c].set(all.subarray(L, L + n)); }
  return lim.minGain;
}
