// stem-stream.js — continuous processing of "a stem with adjusted parameters": the engine and output stage stay open, audio is fed in block by block, and processed blocks come out one by one.
// The state (vocoder phases, compressor and limiter envelopes, EQ filters) is continuous from start to end, so sections fetched one by one have no seams between them.
// Used inside a thread (stem-stream-worker.js); this only computes and does not touch the thread interface, so it can be tested directly in Node.
// Processing order: engine → compressor → look-ahead limiter → EQ → output limiter (only when the EQ is on). The song export (ui/exporter.js) runs through it too.
import { createProEngine, renderOffline, useProWasm } from "../../engine/index.js?v=1";
import { LookaheadLimiter, ENGINE_LIMIT, OUT_LIMIT } from "../../engine/lookahead-limiter.js?v=1";
import { Compressor } from "../../engine/compressor.js?v=1";
import { biquadCoeffs, eqType, eqPreamp, EQ_FREQS, EQ_Q } from "../core.js";
import { engineDelay } from "../audio/latency.js";

const BLOCK = 512;
export class StemStream {
  /** @param d { sampleRate, tempo, pitchSemitones, formantSt, formantEnabled, eq, comp, wasm, drop } (see stem-stream-worker.js) */
  constructor(d) {
    if (d.wasm) useProWasm(d.wasm);
    const sr = d.sampleRate, opts = { sampleRate: sr, tempo: d.tempo, pitchSemitones: d.pitchSemitones, formantSemitones: d.formantSt ?? 0, formantEnabled: !!d.formantEnabled };
    const engine = createProEngine({ channels: 2, sampleRate: sr, timeRatio: 1 / d.tempo, pitchRatio: Math.pow(2, d.pitchSemitones / 12), formantSemitones: opts.formantSemitones, formantEnabled: opts.formantEnabled, formantPreserve: false, formantStrength: 1 });
    const comp = d.comp && d.comp.on ? new Compressor(sr, d.comp) : null; if (comp) comp.enabled = true;
    const limiter = new LookaheadLimiter(sr, ENGINE_LIMIT);              // the same limiter as playback, so an export sounds like what was heard
    const eqOn = !!(d.eq && d.eq.on && d.eq.gains.some((g) => g !== 0));
    // EQ: one biquad per band, with separate state for left and right
    const bands = eqOn ? d.eq.gains.map((g, i) => (g ? { k: biquadCoeffs(eqType(i, d.eq.gains.length), (d.eq.freqs || EQ_FREQS)[i], g, sr, d.eq.q || EQ_Q), z: [new Float64Array(4), new Float64Array(4)] } : null)).filter(Boolean) : [];
    const pre = eqOn ? Math.pow(10, eqPreamp(d.eq.gains) / 20) : 1;
    const outLimiter = eqOn ? new LookaheadLimiter(sr, OUT_LIMIT) : null;
    // dropped at the start: the warm-up + the engine's latency (measured for these parameters, see latency.js) + each limiter's look-ahead
    const delay = engineDelay(renderOffline, opts) + limiter.L + (outLimiter ? outLimiter.L : 0);
    Object.assign(this, { engine, comp, limiter, bands, pre, outLimiter, drop: Math.max(0, d.drop | 0) + delay, tail: engine.tailPadding, extra: limiter.L + (outLimiter ? outLimiter.L : 0), carry: [new Float32Array(0), new Float32Array(0)] });
  }

  /** a block just out of the engine → through the output stage (in place), returns [L, R] */
  chain(ch) {
    if (this.comp) this.comp.process(ch);
    this.limiter.process(ch);
    if (this.bands.length) {
      for (let c = 0; c < 2; c++) {
        const x = ch[c];
        for (const b of this.bands) {
          const k = b.k, z = b.z[c]; let x1 = z[0], x2 = z[1], y1 = z[2], y2 = z[3];
          for (let n = 0; n < x.length; n++) { const v = x[n], y = k.b0 * v + k.b1 * x1 + k.b2 * x2 - k.a1 * y1 - k.a2 * y2; x2 = x1; x1 = v; y2 = y1; y1 = y; x[n] = y; }
          z[0] = x1; z[1] = x2; z[2] = y1; z[3] = y2;
        }
        if (this.pre !== 1) for (let n = 0; n < x.length; n++) x[n] *= this.pre;
      }
    }
    if (this.outLimiter) this.outLimiter.process(ch);
    return ch;
  }

  /** feed a block, return what got processed by it [L, R] (may be empty). end = the last block: flush out the whole tail */
  feed(channels, end) {
    const eng = this.engine, parts = [[], []];
    let total = 0;
    const collect = () => {
      const n = eng.available();
      if (n <= 0) return;
      const ch = this.chain([eng.read(0, n).slice(), eng.read(1, n).slice()]);
      parts[0].push(ch[0]); parts[1].push(ch[1]); total += n;
    };
    // the engine takes 512 at a time (fed the same way as whole-section rendering); the remainder short of 512 from the previous block goes in front of this one
    let L = channels[0], R = channels[1] || channels[0];
    if (this.carry[0].length) { const a = new Float32Array(this.carry[0].length + L.length), b = new Float32Array(a.length); a.set(this.carry[0]); a.set(L, this.carry[0].length); b.set(this.carry[1]); b.set(R, this.carry[1].length); L = a; R = b; }
    let at = 0;
    for (; at + BLOCK <= L.length; at += BLOCK) { eng.push(0, L.subarray(at, at + BLOCK), BLOCK); eng.push(1, R.subarray(at, at + BLOCK), BLOCK); eng.pump(); collect(); }
    this.carry = [L.slice(at), R.slice(at)];
    if (end) {
      if (this.carry[0].length) { eng.push(0, this.carry[0], this.carry[0].length); eng.push(1, this.carry[1], this.carry[1].length); this.carry = [new Float32Array(0), new Float32Array(0)]; }
      // pad with zeros until what the last samples produce has left the engine (see tailPadding in engine/pro-engine-base.js), then a little more to push out what is left in the limiters' delay lines
      for (let pushed = 0, need = this.tail + this.extra + BLOCK; pushed < need; pushed += BLOCK) { const z = new Float32Array(BLOCK); eng.push(0, z, BLOCK); eng.push(1, z, BLOCK); eng.pump(); collect(); }
      if (this.extra) { const ch = this.chain([new Float32Array(this.extra), new Float32Array(this.extra)]); parts[0].push(ch[0]); parts[1].push(ch[1]); total += this.extra; }
    }
    // join them and drop what must be dropped at the start
    const skip = Math.min(this.drop, total); this.drop -= skip;
    const out = [new Float32Array(total - skip), new Float32Array(total - skip)];
    for (let c = 0; c < 2; c++) { let o = -skip; for (const p of parts[c]) { if (o + p.length > 0) out[c].set(o < 0 ? p.subarray(-o) : p, Math.max(0, o)); o += p.length; } }
    return out;
  }
}
