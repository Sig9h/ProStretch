// compressor.js — output compressor (stereo-linked, soft knee, peak detection); real-time and offline share this code
// ============================================================================
// Why: with large boosts, the formant stage raises peaks (measured around 1.7); relying on the limiter alone to clamp them
// distorts transients. So a gentle compression stage sits before the limiter. Defaults (the constants below): threshold −6 dBFS, ratio 3:1,
// 6 dB soft knee, attack 5 ms / release 120 ms, no makeup gain; callers may pass their own (the player's presets do).
// One gain is shared by both channels (keeps the stereo image).
// The soft-knee gain computer and the branching attack / release peak detector are those of Giannoulis, Massberg & Reiss,
// "Digital Dynamic Range Compressor Design—A Tutorial and Analysis", J. Audio Eng. Soc. 60(6), 2012.
//
// Relation to the limiters: the compressor reduces dynamics, the look-ahead limiter (lookahead-limiter.js) still catches peaks after it; the two run in series.
// When off it is a full bypass (samples pass through untouched).

const THRESH_DB = -6;    // Only acts when clearly too loud; normal material is left almost untouched
const RATIO = 3;
const KNEE_DB = 6;
const ATTACK_MS = 5;
const RELEASE_MS = 120;
const MAKEUP_DB = 0;     // No auto makeup gain: loudness should not jump when the switch is toggled

export class Compressor {
  constructor(sampleRate, { thresholdDb = THRESH_DB, ratio = RATIO, kneeDb = KNEE_DB,
                            attackMs = ATTACK_MS, releaseMs = RELEASE_MS, makeupDb = MAKEUP_DB } = {}) {
    this.sr = sampleRate;
    this.thr = Math.pow(10, thresholdDb / 20);
    this.ratio = ratio;
    this.knee = kneeDb;
    this.aAtk = Math.exp(-1 / (sampleRate * attackMs / 1000));
    this.aRel = Math.exp(-1 / (sampleRate * releaseMs / 1000));
    this.makeup = Math.pow(10, makeupDb / 20);
    this.env = 0;      // peak envelope (linear)
    this.gain = 1;     // current gain
    this.enabled = false;
  }

  reset() { this.env = 0; this.gain = 1; }

  /** Change parameters (only the ones given); the envelope and current gain are kept, so adjusting while playing never clicks */
  set({ thresholdDb, ratio, kneeDb, attackMs, releaseMs, makeupDb } = {}) {
    if (Number.isFinite(thresholdDb)) this.thr = Math.pow(10, thresholdDb / 20);
    if (Number.isFinite(ratio)) this.ratio = Math.max(1, ratio);
    if (Number.isFinite(kneeDb)) this.knee = Math.max(0.01, kneeDb);
    if (Number.isFinite(attackMs)) this.aAtk = Math.exp(-1 / (this.sr * Math.max(0.05, attackMs) / 1000));
    if (Number.isFinite(releaseMs)) this.aRel = Math.exp(-1 / (this.sr * Math.max(1, releaseMs) / 1000));
    if (Number.isFinite(makeupDb)) this.makeup = Math.pow(10, makeupDb / 20);
  }

 /** Process multichannel in place; chans is Float32Array[] */
  process(chans) {
    if (!this.enabled) return chans;
    const n = chans[0].length, nc = chans.length;
    for (let i = 0; i < n; i++) {
      // Peak detection: the maximum absolute value across all channels (stereo-linked, so the image does not wobble)
      let pk = 0;
      for (let c = 0; c < nc; c++) { const a = Math.abs(chans[c][i]); if (a > pk) pk = a; }
      const a = pk > this.env ? this.aAtk : this.aRel;
      this.env = a * this.env + (1 - a) * pk;
      // Soft-knee gain computation (dB domain)
      const e = Math.max(this.env, 1e-9);
      const over = 20 * Math.log10(e / this.thr);   // dB above threshold
      let gr = 0;                                    // required attenuation (dB, negative)
      if (over > this.knee / 2) {
        gr = -over * (1 - 1 / this.ratio);
      } else if (over > -this.knee / 2) {
        const t = over + this.knee / 2;              // 0..knee
        gr = -((1 - 1 / this.ratio) * t * t) / (2 * this.knee);
      }
      const g = Math.pow(10, gr / 20) * this.makeup;
      // Gain smoothing (avoids clicks). Makeup is folded into the target gain; otherwise during the first few ms
      // the signal would get makeup before it is compressed, producing an "onset spike".
      const gs = g < this.gain ? this.aAtk : this.aRel;
      this.gain = gs * this.gain + (1 - gs) * g;
      for (let c = 0; c < nc; c++) chans[c][i] *= this.gain;
    }
    return chans;
  }
}
