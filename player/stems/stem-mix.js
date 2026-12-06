// stem-mix.js — the stems after separation: "processed audio" fetched section by section; preview and export both take it from here.
//
// Why sections: reading whole songs into memory and running whole stems through the engine needs memory proportional to the song's length. Four stems of a 7-minute song with only the vocal formant adjusted:
// original + processed + the copy queued for the sound card exceed 1 GB, and the system kills the WebView on a phone.
// So whatever the song's length, sections are always 10 s: only the section being played or exported is read and processed, and each stem keeps only the latest two sections.
// Memory does not depend on the song's length; the cost is computing each section as it comes (trading time for space).
//
// Where a section of audio comes from:
//   · stems without adjustments: read that section straight from the stored stems (sections join naturally)
//   · adjusted ones (tempo / pitch / formant / EQ / compressor): the stem has a processing thread that stays open (stem-stream-worker.js), with the engine's and output stage's state
//     continuous from start to end. Fetching in order (preview playing on, export from start to end) just keeps feeding and collecting, so sections are one continuous sound with no seams.
//     Only a jump elsewhere (dragging the progress bar) opens a new stream: feeding starts a second before that point (warm-up) and the warm-up is dropped; that moment starts from silence anyway, so the join does not matter.
//     When reopening, the stem's previously kept sections are all discarded: they came from another stream and would not join the new one
//
//   const mix = new StemMix({ stems, key, info, wasm });
//   mix.setParams(name, { tempo, pitch, formant, eq, comp });      // eq = array of five band gains or null, comp = compressor parameters or null
//   const ch = await mix.segment(name, j, onpct);                   // [L, R], section j of this stem (on the output timeline)
//   mix.segments / mix.segLen / mix.length(name) / mix.duration
import { note } from "../platform/diag.js";

// seconds per section. Each stem keeps two sections (one cached + one queued for the sound card), so preview takes about stems × 4 sections of memory.
// With 30 s sections four stems take about 170 MB and six about 255 MB; 10 s sections take a third of that. Any shorter and the "next section" would not be ready in time (stems through the engine take a while to compute)
const SEG_SEC = 10;
const PRE_SEC = 1;                                       // when starting a stream mid-song: feed this much earlier (so the engine, compressor and limiter are running first)
const FEED_SEC = 2;                                      // seconds fed to the processing thread at a time
const KEEP = 2;                                          // sections kept per stem (the one playing + the next)

const keyOf = (p) => `${p.tempo}|${p.pitch}|${p.formant}|${p.eq ? p.eq.join(",") : "-"}|${p.comp ? JSON.stringify(p.comp) : "-"}`;
export const isPlain = (p) => Math.abs(p.tempo - 1) < 0.005 && Math.abs(p.pitch) < 0.005 && Math.abs(p.formant) < 0.005 && !p.eq && !p.comp;

export class StemMix {
  /** @param {{ stems: import("./stems.js").Stems, key: string, info: any, wasm?: any }} o   info = the result of stems.info(key) */
  constructor({ stems, key, info, wasm = null }) {
    this.stems = stems; this.key = key; this.info = info; this.wasm = wasm;
    this.rate = info.sampleRate; this.srcLength = info.length;
    this.rows = new Map();                               // name → { p, key, cache: Map(section → { key, ch }), pending: Map(section → Promise) }
    this.queue = Promise.resolve(); this.gen = 0; this.dead = false;
    /** open a processing stream: returns { feed(channels, end) → Promise<[L, R]>, close() }. Opens a thread by default; tests substitute direct computation */
    this.openStream = (opts) => openWorkerStream(opts);
  }
  _row(name) { let r = this.rows.get(name); if (!r) { r = { p: { tempo: 1, pitch: 0, formant: 0, eq: null, comp: null }, key: "", cache: new Map(), pending: new Map(), stream: null }; r.key = keyOf(r.p); this.rows.set(name, r); } return r; }
  /** change this stem's parameters. If they changed, previously computed sections are void. Returns whether they changed */
  setParams(name, p) {
    const r = this._row(name), k = keyOf(p);
    if (k === r.key) return false;
    r.p = { ...p }; r.key = k; r.cache.clear(); r.pending.clear(); this._closeStream(r);
    return true;
  }
  /** this stem's length after processing (samples): different when the tempo changes */
  length(name) { return Math.max(1, Math.round(this.srcLength / this._row(name).p.tempo)); }
  /** the length of the longest stem */
  get total() { let n = 1; for (const name of this.rows.keys()) n = Math.max(n, this.length(name)); return n; }
  get duration() { return this.total / this.rate; }
  /** samples per section */
  get segLen() { return Math.round(SEG_SEC * this.rate); }
  get segments() { return Math.max(1, Math.ceil(this.total / this.segLen)); }
  /** whether section j of this stem is computed and kept */
  has(name, j) { const r = this._row(name), c = r.cache.get(j); return !!c && c.key === r.key; }
  /** the kept section (null if none): used when queueing sources, without waiting */
  peek(name, j) { const r = this._row(name), c = r.cache.get(j); return c && c.key === r.key ? c.ch : null; }
  _closeStream(r) { if (r.stream) { try { r.stream.io.close(); } catch { /* already closed */ } r.stream = null; } }
  /** whether section j of this stem goes through the engine (the kind that has to be waited for) */
  heavy(name) { return !isPlain(this._row(name).p); }

  /** section j of this stem: [L, R] (Float32Array). Sections beyond this stem's length are empty (length 0). Throws "cancelled" if cancel() is called meanwhile */
  segment(name, j, onpct) {
    const r = this._row(name), hit = r.cache.get(j);
    if (hit && hit.key === r.key) return Promise.resolve(hit.ch);
    const waiting = r.pending.get(j);
    if (waiting && waiting.key === r.key) return waiting.promise;
    const key = r.key, gen = this.gen;
    const promise = this._make(name, r, j, onpct, gen).then((ch) => {
      if (r.pending.get(j) && r.pending.get(j).promise === promise) r.pending.delete(j);
      if (key === r.key && gen === this.gen) {
        r.cache.set(j, { key, ch });
        // keep only the latest two sections: drop the one furthest from this section first
        while (r.cache.size > KEEP) { let far = -1, d = -1; for (const k of r.cache.keys()) if (Math.abs(k - j) > d) { d = Math.abs(k - j); far = k; } if (far === j) break; r.cache.delete(far); }
      }
      return ch;
    }, (err) => { if (r.pending.get(j) && r.pending.get(j).promise === promise) r.pending.delete(j); throw err; });
    r.pending.set(j, { key, promise });
    return promise;
  }
  /** make a section: [L, R] */
  async _make(name, r, j, onpct, gen) {
    const p = r.p, seg = this.segLen, len = this.length(name), a = j * seg, b = Math.min(len, a + seg);
    if (b <= a) return [new Float32Array(0), new Float32Array(0)];
    const stop = () => { if (gen !== this.gen || this.dead) throw new Error("cancelled"); };
    if (isPlain(p)) {
      const got = await this.stems.readRange(this.key, [name], a, b, this.info);
      stop();
      if (!got || !got[name]) throw new Error("missing");
      return got[name];
    }
    // queue: only one stem computes at a time (several streams at once are not faster)
    const run = this.queue.then(async () => {
      stop();
      const t = p.tempo, key = r.key, n = b - a;
      let st = r.stream;
      if (!st || st.key !== key || st.next !== j) {
        // cannot continue (first time, jumped elsewhere, parameters changed): open a new stream and start feeding a second before this section. Previously kept sections belong to another stream and are dropped
        this._closeStream(r); r.cache.clear();
        note(`stem processing: open a stream, section ${j}, tempo ×${t}, pitch ${p.pitch}, formant ${p.formant}, EQ ${p.eq ? "on" : "off"}, compressor ${p.comp ? "on" : "off"}`);
        const pre = j === 0 ? 0 : Math.round(PRE_SEC * this.rate * t), inA = Math.max(0, Math.floor(a * t) - pre);
        const io = await this.openStream({ sampleRate: this.rate, tempo: t, pitchSemitones: p.pitch, formantSt: p.formant, formantEnabled: Math.abs(p.formant) >= 0.005,
          eq: { on: !!p.eq, gains: p.eq || [] }, comp: p.comp, wasm: this.wasm, drop: Math.max(0, a - Math.round(inA / t)) });
        if (this.dead) { io.close(); throw new Error("cancelled"); }      // the panel closed while the thread was starting: its rows are gone, so nothing would ever close this stream
        st = r.stream = { key, io, next: j, inPos: inA, ended: false, parts: [[], []], have: 0 };
        stop();
      }
      // keep feeding until this section is complete (or the song has been fed entirely)
      const step = Math.max(4096, Math.round(FEED_SEC * this.rate * t));
      while (st.have < n && !st.ended) {
        const from = st.inPos, to = Math.min(this.srcLength, from + step), end = to >= this.srcLength;
        const got = await this.stems.readRange(this.key, [name], from, to, this.info);
        stop();
        if (!got || !got[name]) throw new Error("missing");
        const out = await st.io.feed(got[name], end);
        stop();
        if (r.stream !== st) throw new Error("cancelled");
        st.inPos = to; st.ended = end;
        if (out[0].length) { st.parts[0].push(out[0]); st.parts[1].push(out[1]); st.have += out[0].length; }
        if (onpct) onpct(Math.min(99, (st.have / n) * 100));
      }
      // take this section's n samples, keep the extra for the next section; if the song is fed entirely and it is still short (a few samples at the tail), pad with zeros
      const ch = [new Float32Array(n), new Float32Array(n)];
      for (let c = 0; c < 2; c++) {
        let o = 0; const rest = [];
        for (const part of st.parts[c]) { if (o >= n) { rest.push(part); continue; } const m = Math.min(part.length, n - o); ch[c].set(part.subarray(0, m), o); o += m; if (m < part.length) rest.push(part.subarray(m)); }
        st.parts[c] = rest;
      }
      st.have = Math.max(0, st.have - n); st.next = j + 1;
      return ch;
    });
    this.queue = run.catch(() => {});
    return run;
  }
  /** stop everything being computed (parameters changed again / the panel closed). Kept sections remain; half-computed streams cannot be continued and are closed */
  cancel() {
    this.gen++;
    this.queue = Promise.resolve();
    for (const r of this.rows.values()) { r.pending.clear(); this._closeStream(r); }
  }
  /** the panel closed: release everything */
  destroy() { this.dead = true; this.cancel(); for (const r of this.rows.values()) r.cache.clear(); this.rows.clear(); }
}

/** open a processing thread wrapped as { feed, close }. Only one feed can be in flight at a time (StemMix feeds in a queue anyway) */
export function openWorkerStream(opts) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL("./stem-stream-worker.js", import.meta.url), { type: "module" });
    let waiting = null, closed = false, opened = false;
    // an error before "ready" means the stream never opened: nobody holds it, so the thread is ended here
    const fail = (err) => { const p = waiting; waiting = null; if (p) p.reject(err); else if (!opened) { w.terminate(); reject(err); } };
    w.onmessage = (e) => {
      const d = e.data || {};
      if (d.type === "ready") { opened = true; resolve({
        feed: (channels, end) => new Promise((res, rej) => { if (closed) { rej(new Error("cancelled")); return; } waiting = { resolve: res, reject: rej }; w.postMessage({ type: "feed", channels, end }, channels.map((c) => c.buffer)); }),
        close: () => { closed = true; w.terminate(); const p = waiting; waiting = null; if (p) p.reject(new Error("cancelled")); },
      }); }
      else if (d.type === "out") { const p = waiting; waiting = null; if (p) p.resolve(d.channels); }
      else if (d.type === "error") fail(new Error(d.message));
    };
    w.onerror = (e) => fail(new Error((e && e.message) || "worker failed"));
    w.postMessage({ type: "open", ...opts });
  });
}
