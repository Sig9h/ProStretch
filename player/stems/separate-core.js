// separate-core.js — the runtime-independent part of stem separation (splitting a song into vocals / drums / bass / other):
// forward and inverse spectral transforms, cutting the whole song into sections fed to the model, and overlapping the results back together.
//
// The model itself (a neural network) only takes and returns spectra: STFT and iSTFT stay outside and are done here,
// so the same model file runs in the browser, on iOS and on Android (runtimes differ in their support for STFT operators).
// The native side of the app has the same algorithm (iOS: ProStretchStemsCore.swift), and both must give matching results: change one, change the other.
//
// Model inputs and outputs (every model is wrapped like this when exported, see tools/separate/):
//   input   spec (1, 4, F, T): channel = audio channel×2 + (real 0 / imaginary 1)          [+ wave (1, 2, chunk): when the model has a "waveform" branch]
//   output  out  (1, sources×4, F, T): channel = source×4 + audio channel×2 + (real / imag)  [+ wave_out (1, sources×2, chunk)]
//   each source = iSTFT(its 4 channels in out) + its 2 channels in wave_out
// Models differ only in how the STFT is done (the "layout"):
//   scnet   rectangular window, × 1/√n_fft; the end of the section is zero-padded to an even frame count (the model does a real FFT along time), half a window mirrored at both ends; F = n_fft/2 + 1
//   center  (RoFormer) hann window, not normalised; half a window mirrored at both ends; T = chunk/hop + 1 (chunk must be a multiple of hop); F = n_fft/2 + 1
//   demucs  (HTDemucs) hann window, × 1/√n_fft; first mirror-pad left 3hop/2, right 3hop/2 + (le·hop − chunk) (le = ⌈chunk/hop⌉), then proceed as center,
//           dropping 2 frames at each end and the highest bin; T = le, F = n_fft/2
// The window and normalisation can also be given explicitly (otherwise the layout's defaults are used).
// Each layout reproduces its models' own STFT code: scnet that of SCNet (W. Tong et al., "SCNet: Sparse Compression Network for Music Source Separation",
// ICASSP 2024; https://github.com/starrytong/SCNet), center that of the BS-RoFormer and Mel-Band RoFormer implementation (W.-T. Lu et al., ICASSP 2024;
// J.-C. Wang, W.-T. Lu, M. Won, 2023; https://github.com/lucidrains/BS-RoFormer), demucs HTDemucs._spec / _ispec (S. Rouard, F. Massa, A. Défossez, "Hybrid
// Transformers for Music Source Separation", ICASSP 2023; https://github.com/facebookresearch/demucs), a convention that Hybrid Demucs introduced (A. Défossez,
// "Hybrid Spectrogram and Waveform Source Separation", ISMIR 2021 Workshop on Music Source Separation).
import { FastFFT } from "../../engine/fft.js?v=1";

/** scnet layout: the zero padding and frame count for a section length chunk (computed the same way as when the model was exported; both sides must agree) */
export function frameLayout(chunk, hop) {
  let pad = hop - (chunk % hop);
  if (((chunk + pad) / hop) % 2 === 0) pad += hop;
  return { pad, frames: (chunk + pad) / hop + 1 };
}

const DEFAULTS = { scnet: { window: "rect", normalized: true }, center: { window: "hann", normalized: false }, demucs: { window: "hann", normalized: true } };

export class SpecCodec {
  /** @param {{ layout?: "scnet"|"center"|"demucs", nfft?: number, hop?: number, chunk: number, sources: number, window?: "rect"|"hann", normalized?: boolean }} o */
  constructor({ layout = "scnet", nfft = 4096, hop = 1024, chunk, sources, window, normalized }) {
    if (!DEFAULTS[layout]) throw new Error(`unknown layout: ${layout}`);
    this.layout = layout; this.nfft = nfft; this.hop = hop; this.chunk = chunk; this.sources = sources;
    const half = nfft >> 1;
    // inner = the stretch the STFT runs over (this section of the song plus the padding the layout needs), pre = where this section starts within inner;
    // inner/hop + 1 frames in total, of which T frames from frame skip go to the model; the model sees F bins
    if (layout === "scnet") { const f = frameLayout(chunk, hop); this.pre = 0; this.inner = chunk + f.pad; this.skip = 0; this.T = f.frames; this.F = half + 1; }
    else if (layout === "center") { if (chunk % hop) throw new Error("chunk must be a multiple of hop"); this.pre = 0; this.inner = chunk; this.skip = 0; this.T = chunk / hop + 1; this.F = half + 1; }
    else { const le = Math.ceil(chunk / hop); this.pre = (hop >> 1) * 3; this.inner = le * hop + 2 * this.pre; this.skip = 2; this.T = le; this.F = half; }
    this.allFrames = this.inner / hop + 1;
    const d = DEFAULTS[layout]; this.normalized = normalized ?? d.normalized;
    this.win = new Float32Array(nfft);
    for (let i = 0; i < nfft; i++) this.win[i] = (window ?? d.window) === "hann" ? 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / nfft) : 1;
    this.fft = new FastFFT(nfft);
    this.buf = new Float64Array(nfft);
    this.padded = new Float32Array(this.inner + nfft);
    this.ola = new Float64Array(this.inner + nfft);
    // sum of squared windows at each sample after overlap-add (the inverse divides by it; like torch.istft it counts "all frames", including those not given to the model)
    this.env = new Float32Array(this.inner + nfft);
    for (let t = 0; t < this.allFrames; t++) for (let i = 0, o = t * hop; i < nfft; i++) this.env[o + i] += this.win[i] * this.win[i];
    this.inSize = 4 * this.F * this.T; this.outSize = sources * this.inSize;
  }

  /** a stereo section (chunk samples each, missing ones count as 0) → the model input (length 4·F·T, ordered channel, frequency, time) */
  encode(left, right, dst = new Float32Array(this.inSize)) {
    const { nfft, hop, F, T, inner, pre, skip, padded, buf, fft, win, chunk } = this, half = nfft >> 1, scale = this.normalized ? 1 / Math.sqrt(nfft) : 1, plane = F * T;
    for (let ch = 0; ch < 2; ch++) {
      const src = ch ? right : left, n = Math.min(src.length, chunk), at = half + pre;
      padded.fill(0); padded.set(n === src.length ? src : src.subarray(0, n), at);
      // demucs: first mirror-pad this section's own ends (pre on the left, up to inner on the right)
      if (pre) { for (let i = 1; i <= pre; i++) padded[at - i] = padded[at + i]; for (let i = 0, m = inner - pre - chunk; i < m; i++) padded[at + chunk + i] = padded[at + chunk - 2 - i]; }
      for (let i = 1; i <= half; i++) { padded[half - i] = padded[half + i]; padded[half + inner - 1 + i] = padded[half + inner - 1 - i]; }   // then mirror half a window at both ends (endpoints not repeated)
      const re = ch * 2 * plane, im = re + plane;
      for (let t = 0; t < T; t++) {
        const o = (t + skip) * hop;
        for (let i = 0; i < nfft; i++) buf[i] = padded[o + i] * win[i];
        fft.packedForward(buf, buf);
        dst[re + t] = buf[0] * scale; dst[im + t] = 0;
        if (F > half) { dst[re + half * T + t] = buf[1] * scale; dst[im + half * T + t] = 0; }
        for (let k = 1; k < half; k++) { dst[re + k * T + t] = buf[2 * k] * scale; dst[im + k * T + t] = buf[2 * k + 1] * scale; }
      }
    }
    return dst;
  }

  /** the model output (length sources·4·F·T) → a pair [L, R] per source (chunk samples each). wave = the model's waveform branch (length sources·2·chunk, optional), added in */
  decode(out, wave) {
    const { nfft, hop, F, T, pre, skip, buf, fft, ola, env, win, chunk } = this, half = nfft >> 1, scale = (this.normalized ? Math.sqrt(nfft) : 1) / nfft, plane = F * T, res = [];
    for (let s = 0; s < this.sources; s++) {
      const pair = [];
      for (let ch = 0; ch < 2; ch++) {
        const re = (s * 4 + ch * 2) * plane, im = re + plane;
        ola.fill(0);
        for (let t = 0; t < T; t++) {
          buf[0] = out[re + t]; buf[1] = F > half ? out[re + half * T + t] : 0;
          for (let k = 1; k < half; k++) { buf[2 * k] = out[re + k * T + t]; buf[2 * k + 1] = out[im + k * T + t]; }
          fft.packedInverse(buf, buf);
          for (let i = 0, o = (t + skip) * hop; i < nfft; i++) ola[o + i] += buf[i] * win[i];
        }
        const y = new Float32Array(chunk), at = half + pre, w = wave ? (s * 2 + ch) * chunk : -1;
        for (let i = 0; i < chunk; i++) y[i] = (ola[at + i] * scale) / env[at + i] + (w >= 0 ? wave[w + i] : 0);
        pair.push(y);
      }
      res.push(pair);
    }
    return res;
  }
}

/** the SCNet codec: SpecCodec with the scnet layout */
export class ScnetCodec extends SpecCodec {
  constructor(o) { super({ ...o, layout: "scnet" }); }
}

/** Headroom when storing stems: the stored 16-bit value = sound ÷ STEM_HEADROOM × 32767, multiplied back on read (info.scale).
 *  Why: in a loud song a single stem can peak higher than the original (the stems partly cancel to make the original). Stored at full scale, the excess samples would be clipped;
 *  in one loud song 0.1% of the drum stem's samples clipped. 6 dB of headroom (÷2) costs a noise floor raised from −96 dB to −90 dB, inaudible. */
export const STEM_HEADROOM = 2;

/** Silence gate: where the original's peak in a small cell is below GATE_LO every stem is zeroed, above GATE_HI untouched, linear in dB in between.
 *  Why: where the original is silent (or too quiet to hear), the model produces a layer of noise of its own; measured on digital silence, the stems of SCNet-Tran sum to about −72 dBFS,
 *  and a song with a very quiet intro has an audible hiss at the start until the music covers it. Where the original has no sound, no stem should either. */
export const GATE_WIN = 256, GATE_LO = 10 ** (-78 / 20), GATE_HI = 10 ** (-66 / 20);
/**
 * a block of the original (L, R, count samples each) → the gate (0..1) for each sample in this block, written into gain (length ≥ count).
 * The peak is taken every GATE_WIN samples (including one cell before and after, so transient heads and tails are not cut), interpolated linearly between cells.
 * All three implementations (here, ProStretchStemsCore.swift, ProStretchStems.java) are written the same. Returns whether this block has anything other than 1 (all 1 means no multiplication is needed).
 */
export function silenceGate(l, r, count, gain) {
  const W = GATE_WIN, nw = Math.max(1, Math.ceil(count / W)), pk = new Float32Array(nw);
  for (let w = 0; w < nw; w++) { let m = 0; for (let i = w * W, e = Math.min(count, i + W); i < e; i++) { const x = Math.abs(l[i]), y = Math.abs(r[i]); if (x > m) m = x; if (y > m) m = y; } pk[w] = m; }
  const g = new Float32Array(nw), span = Math.log(GATE_HI / GATE_LO);
  let any = false;
  for (let w = 0; w < nw; w++) {
    const m = Math.max(pk[w], w > 0 ? pk[w - 1] : 0, w + 1 < nw ? pk[w + 1] : 0);
    g[w] = m >= GATE_HI ? 1 : m <= GATE_LO ? 0 : Math.log(m / GATE_LO) / span;
    if (g[w] < 1) any = true;
  }
  if (!any) return false;
  for (let i = 0; i < count; i++) { const x = (i + 0.5) / W - 0.5, w0 = Math.max(0, Math.min(nw - 1, Math.floor(x))), w1 = Math.min(nw - 1, w0 + 1), f = Math.max(0, Math.min(1, x - w0)); gain[i] = g[w0] + (g[w1] - g[w0]) * f; }
  return true;
}

/**
 * Separate a whole song. Section by section, neighbouring sections overlapping by half and blended with a triangular window (the ends of a section lack context and are least accurate, so they get the least weight).
 * Results are delivered as they are computed: after each section its first half is final (no later section will cover it) and goes to onBlock right away;
 * so the stems of a whole song never need to be in memory at once (four stems of a 4-minute song are 340 MB of floats).
 * The first section starts half a section before the song (padded with silence): otherwise the song's first half-section would be covered by only one section, at its least accurate edge;
 * measured, the error in the first half second was about 17 dB higher than elsewhere. With one more section the start of the song has two overlapping sections like the middle.
 * every finished block also goes through a silence gate (see silenceGate).
 * @param {{ left: Float32Array, right: Float32Array, codec: SpecCodec,
 *           run: (spec: Float32Array, wave: Float32Array | null) => Promise<Float32Array | { out: Float32Array, wave?: Float32Array }>,
 *                    // the model: spec = codec.encode's result; wave = this section's waveform (L then R, chunk each; only given when needWave)
 *           needWave?: boolean,          // the model has a waveform branch
 *           residual?: boolean,          // deliver one extra stem (last) = the original minus the model's sources (vocals-only models get the accompaniment this way)
 *           onBlock: (start: number, count: number, stems: Float32Array[][]) => void | Promise<void>,   // stems[source][channel], only valid during this callback (the next section overwrites it)
 *           onProgress?: (done: number, total: number) => void, shouldStop?: () => boolean }} o
 * @returns {Promise<boolean>}  finished → true; stopped midway → false
 */
export async function separateSong({ left, right, codec, run, needWave = false, residual = false, onBlock, onProgress, shouldStop }) {
  const n = left.length, cs = codec.chunk, step = cs >> 1, total = Math.max(1, Math.ceil(n / step)) + 1, ns = codec.sources + (residual ? 1 : 0);
  const win = new Float32Array(cs);
  for (let i = 0; i < cs; i++) win[i] = Math.max(1e-3, i < step ? i / step : (cs - i) / (cs - step));
  const acc = Array.from({ length: ns }, () => [new Float32Array(cs), new Float32Array(cs)]);
  const wsum = new Float32Array(cs), spec = new Float32Array(codec.inSize), a = new Float32Array(cs), b = new Float32Array(cs);
  const wave = needWave ? new Float32Array(2 * cs) : null;
  const out = Array.from({ length: ns }, () => [new Float32Array(step), new Float32Array(step)]);
  const gate = new Float32Array(cs);
  for (let k = 0, st = -step; st < n; k++, st += step) {
    if (shouldStop?.()) return false;
    const from = Math.max(0, st), lead = from - st, m = Math.min(cs, n - st);       // lead: how much of this section lies before the song starts (only the first section has any)
    a.fill(0); b.fill(0); a.set(left.subarray(from, st + m), lead); b.set(right.subarray(from, st + m), lead);
    if (wave) { wave.set(a, 0); wave.set(b, cs); }
    const res = await run(codec.encode(a, b, spec), wave);
    const parts = res instanceof Float32Array ? codec.decode(res) : codec.decode(res.out, res.wave);
    if (residual) {
      const rest = [new Float32Array(a), new Float32Array(b)];
      for (const pair of parts) for (let ch = 0; ch < 2; ch++) { const src = pair[ch], dst = rest[ch]; for (let i = 0; i < cs; i++) dst[i] -= src[i]; }
      parts.push(rest);
    }
    for (let s = 0; s < parts.length; s++) for (let ch = 0; ch < 2; ch++) {
      const src = parts[s][ch], dst = acc[s][ch];
      for (let i = 0; i < m; i++) dst[i] += src[i] * win[i];
    }
    for (let i = 0; i < m; i++) wsum[i] += win[i];
    // the final part: normally the first half; the last section (nothing after it) entirely. The half before the song starts is not delivered
    const last = st + step >= n, count = last ? m : step;
    if (st >= 0) {
      const gated = silenceGate(a, b, count, gate);
      for (let s = 0; s < acc.length; s++) for (let ch = 0; ch < 2; ch++) {
        const src = acc[s][ch], dst = out[s][ch].length >= count ? out[s][ch] : (out[s][ch] = new Float32Array(count));
        if (gated) for (let i = 0; i < count; i++) dst[i] = (src[i] / wsum[i]) * gate[i];
        else for (let i = 0; i < count; i++) dst[i] = src[i] / wsum[i];
      }
      await onBlock(st, count, out.map((pair) => pair.map((ch) => ch.subarray(0, count))));
    }
    for (let s = 0; s < acc.length; s++) for (let ch = 0; ch < 2; ch++) { const src = acc[s][ch]; src.copyWithin(0, step); src.fill(0, cs - step); }
    wsum.copyWithin(0, step); wsum.fill(0, cs - step);
    onProgress?.(k + 1, total);
    if (last) break;
  }
  return true;
}
