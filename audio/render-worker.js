// render-worker.js — render thread: the Pro engine runs here and its output goes to the AudioWorklet over a MessagePort
//
// Why not run it on the audio thread: the audio thread must deliver every 128 samples (about 2.7 ms), so one slow engine frame
// means a crackle; a Worker has no such deadline, and as long as the average speed is high enough the output queue absorbs the jitter.
//
// Protocol (main thread → worker):
//   {type:"init", port, sampleRate, channels, tempo, pitchSemitones, formantSt, formantPreserve,
//    formantEnabled, formantStrength, wasm}      port = MessagePort to the worklet; wasm = bytes of pro-engine.wasm (optional)
// (worklet → worker, via port):
//   {type:"in", chunks:[Float32Array,...]}      input blocks (copied, transferable). Four channels = [rest L, rest R, vocals L, vocals R]: see createDual
//   {type:"inputDone"}                          the whole source has been fed → pad with zeros to push out the tail
//   {type:"params", tempo?, pitchSemitones?, formantSt?, formantPreserve?, formantEnabled?, formantStrength?}
//   {type:"ack", played}                        output samples the worklet has played (cumulative)
//   {type:"reset", gen}                         seek / song change: start from a cleared engine; gen = the worklet's round number (returned with "out" and "rate" so the worklet can tell stale ones)
//   {type:"gen", gen}                           the round number alone: sent when the worklet is given this thread's port and has nothing under way to restart
//   {type:"cushion", on}                        buffer more (WATER_CUSHION) while on: the page is in the background or has just come back
//   {type:"starved"}                            the worklet ran out of audio: buffer more (WATER_STARVED) for the next 6 s
// (worker → worklet):
//   {type:"out", ch:[Float32Array,...], consumed, posted, drained, held, frame, gen}
//     consumed = input samples consumed by this batch (the worklet uses it to account for input "in flight"); posted = cumulative output samples sent;
//     drained = true on the last message of a song (no audio in it): the tail has been pushed out and everything was sent;
//     held = output rendered in the engine but not yet sent; frame = the engine's window length (the worklet maps the playhead to the moment being heard with both);
//     gen = round number (from reset). The worklet only accepts the current round: on a seek the worklet resets first and then tells this side, and the one or two batches sent meanwhile from the old position
//     arrive late; accepting them would play a blip of old audio and charge their "consumed" against the new position (about one feed block, 85 ms), leaving the playhead and the metronome off from then on
//   {type:"rate", at, tempo, pitchSemitones, gen}
//     multiplier changed: output from sample at onwards (same count as posted) is rendered at the new multiplier; earlier output (already sent, or already rendered in the engine) is still the old one.
//     The worklet uses this to know "what speed the part being heard right now plays at": after a tempo change the old speed is still heard for a few tenths of a second (the buffer), and progress and the metronome must follow that
//   {type:"dbgErr", msg}                        an exception in a message handler here (the worklet passes it on to the main thread)
import { createProEngine, useProWasm } from "../engine/index.js?v=1";

const BATCH = 256;             // samples per message: a trade-off between message granularity and "how much silence is padded when starved"
// Output water level: stop rendering when output sent but not yet played exceeds this. Without it the worker would pre-render the whole file into the queue,
// and parameter changes would only be heard after the old audio in the queue had played.
// 0.18 steady, 0.12 while a knob is turned. Why so thick: on iPhone (WebKit) messages between this thread and the playback thread
// are relayed through the main thread, and when it is busy (redrawing while a knob turns, changing songs, opening panels, analysing the library) they arrive late; a thin buffer underruns
// (clicks while turning a knob on a device, two underruns when opening the settings panel in the simulator, all from this). The engine itself is not slow (over 100× real time); only the margin was missing.
const WATER_SECONDS = 0.18;    // steady
const WATER_DRAGGING = 0.12;   // just after a parameter change (within 250 ms): a lower level = faster response (roughly the delay from turning a knob to hearing it)
const WATER_STARVED = 0.35;    // just after an underrun (for 6 s after the playback thread reports starved): stability first
// The page is in the background, or the first second or two after returning: nobody is turning knobs, so stability matters more than response; buffer more.
// When a phone returns from the background the main thread and GPU are very busy for a moment and the render thread is often a step late; at the levels above the sound drops out briefly.
const WATER_CUSHION = 0.35;
// Pitch glide: opts.pitchSemitones is the target pitch, pitchNow is what the engine uses right now. A pitch change does not jump; every frame moves a little closer to the target
// (exponential approach, with the time constant in "output audio time", independent of how much the render thread processes at once). Dragging the knob step by step therefore becomes one smooth line.
// No glide on song change / seek (reset): the new section uses the target directly.
const GLIDE_TAU = 0.045;       // seconds: about 3 time constants (0.13 s) to cover 95%
const GLIDE_SNAP = 0.02;       // semitones: closer than this snaps to the target

class RenderLoop {
  engine = null;
  opts = null;
  pendingIn = [];            // input blocks not yet fed to the engine
  tailPushed = false;        // the zero padding after the end of the source has been pushed
  drained = false;
  ackedOut = 0;              // output samples the worklet has played
  postedOut = 0;             // output samples sent to the worklet
  reportedConsumed = 0;      // "input samples consumed by the engine" already reported to the worklet
  cushion = false;
  starvedUntil = -Infinity;  // buffer more until then (6 s after the worklet reported an underrun). reset() leaves it: a seek or a song change does not make a slow moment pass
  lastParamAt = -Infinity;   // time of the last parameter change (performance.now)
  gen = 0;                   // round number (from the worklet's reset / gen; it travels on a different channel from init and either may arrive first, so it is not kept in opts)
  resetAt = -Infinity;       // time of the last engine rebuild (song change, seek)
  warmedUp = false;
  pitchNow = 0;
  dualNow = false;       // whether the current engine is the "vocals only" kind: decided by whether the first input after a reset has 4 or 2 channels

  // methods bound to the object: this.xxx can be passed straight to events and other functions
  constructor() { for (const k of Object.getOwnPropertyNames(RenderLoop.prototype)) if (k !== "constructor" && typeof this[k] === "function") this[k] = this[k].bind(this); }
  /** start: begin receiving messages from the playback thread (worklet) */
  boot() {
    self.onmessage = (e) => this.guarded(e.data);
  }
  ratios() { return [1 / (this.opts.tempo || 1), Math.pow(2, this.pitchNow / 12)]; }
  /** one gliding frame: move towards the target by the audio duration this frame will produce; returns whether it is still gliding */
  glideStep() {
    const target = this.opts.pitchSemitones || 0, gap = target - this.pitchNow;
    if (gap === 0) return false;
    const seconds = this.engine.synthesisHop / Math.pow(2, this.pitchNow / 12) / this.opts.sampleRate;
    this.pitchNow = Math.abs(gap) <= GLIDE_SNAP ? target : this.pitchNow + gap * (1 - Math.exp(-seconds / GLIDE_TAU));
    this.engine.setRatios(...this.ratios());
    return this.pitchNow !== target;
  }
  /**
   * Warm-up: run the engine on a short burst of noise before real playback. Code has to run a number of times before it is compiled to optimised machine code
   * (very noticeable for the JS implementation, and wasm has tiered compilation too); without it the first frames after playback starts are slow and show up as underruns at the start.
   * Done once per Worker, takes a few tens of ms.
   */
  warmUp() {
    if (this.warmedUp) return;
    this.warmedUp = true;
    const warm = createProEngine({ channels: this.opts.channels, sampleRate: this.opts.sampleRate, timeRatio: 1, pitchRatio: Math.pow(2, 3 / 12) });   // pitch ≠ 0: also exercises the formant path
    const block = new Float32Array(warm.analysisHop), sink = new Float32Array(8192);
    let seed = 1;
    const run = (frames) => {
      for (let f = 0; f < frames; f++) {
        for (let i = 0; i < block.length; i++) { seed = (seed * 1664525 + 1013904223) >>> 0; block[i] = (seed / 4294967296 - 0.5) * 0.25; }
        for (let c = 0; c < this.opts.channels; c++) warm.push(c, block, block.length);
        warm.pump();
        for (let n = warm.available(); n > 0; n = warm.available()) for (let c = 0; c < this.opts.channels; c++) warm.readInto(c, sink, Math.min(n, sink.length));
      }
    };
    run(60);
    warm.setRatios(2, 1);          // the stretching case (a different analysis window, different hop relationship)
    run(30);
  }
  /**
   * The "vocals only" engine: the source has 4 channels [rest L, rest R, vocals L, vocals R] (only after stem separation, see player/stems/stem-play.js),
   * inside are two identical engines whose tempo and pitch change together, with the formant applied only to the vocal one; on read the two are summed back to 2 channels.
   * The hops of both engines depend only on tempo and pitch, not on content, so they always produce the same number of samples and stay aligned.
   */
  createDual(cfg) {
    const a = createProEngine({ ...cfg, channels: 2, formantEnabled: false }), b = createProEngine({ ...cfg, channels: 2 });
    return {
      dual: true, channels: 4, outChannels: 2,
      get analysisHop() { return a.analysisHop; }, get synthesisHop() { return a.synthesisHop; }, get frameSize() { return a.frameSize; }, get tailPadding() { return a.tailPadding; },
      get consumedIn() { return a.consumedIn; }, get queuedInput() { return Math.max(a.queuedInput, b.queuedInput); },
      push(c, data, n) { (c < 2 ? a : b).push(c & 1, data, n); },
      pump() { a.pump(); b.pump(); },
      available() { return Math.min(a.available(), b.available()); },
      read(c, n) { const x = a.read(c, n), y = b.read(c, n); for (let i = 0; i < x.length; i++) x[i] += y[i]; return x; },
      setRatios(t, p) { a.setRatios(t, p); b.setRatios(t, p); },
      reset() { a.reset(); b.reset(); },
      setFormantSemitones(v) { b.setFormantSemitones(v); }, setFormantPreserve(v) { b.setFormantPreserve(v); },
      setFormantEnabled(v) { b.setFormantEnabled(v); }, setFormantStrength(v) { b.setFormantStrength(v); },
    };
  }
  buildEngine() {
    const [timeRatio, pitchRatio] = this.ratios();
    const cfg = { channels: this.opts.channels, sampleRate: this.opts.sampleRate, timeRatio, pitchRatio,
      formantSemitones: this.opts.formantSt, formantPreserve: this.opts.formantPreserve, formantEnabled: this.opts.formantEnabled, formantStrength: this.opts.formantStrength };
    this.engine = this.dualNow ? this.createDual(cfg) : createProEngine(cfg);
  }
  reset() {
    this.pitchNow = this.opts.pitchSemitones || 0;
    // The same kind of engine as before (one, or the pair for a source with a vocal stem): clear it and give it the current parameters. That equals a new engine sample for sample
    // (test/engine-reuse.test.mjs), and the wasm build keeps its memory instead of growing a new instance on every seek. Another kind: build it
    const e = this.engine;
    if (e && !!e.dual === !!this.dualNow) {
      e.reset();
      e.setRatios(...this.ratios());
      e.setFormantSemitones(this.opts.formantSt); e.setFormantPreserve(this.opts.formantPreserve); e.setFormantEnabled(this.opts.formantEnabled); e.setFormantStrength(this.opts.formantStrength);
    } else this.buildEngine();
    this.pendingIn = []; this.tailPushed = false; this.drained = false;
    this.ackedOut = 0; this.postedOut = 0; this.reportedConsumed = 0;
    this.opts.inputDone = false;
    this.resetAt = performance.now(); this.lastParamAt = -Infinity;
  }
  post(ch, isDrained) {
    const consumed = this.engine.consumedIn - this.reportedConsumed;
    this.reportedConsumed = this.engine.consumedIn;
    // held = output already rendered in the engine but not yet read; frame = the engine's window length. The worklet uses them to map the "input-domain playhead" to the moment being heard
    // (the engine has an inherent latency of about one window)
    this.opts.port.postMessage({ type: "out", ch, consumed, posted: this.postedOut, drained: isDrained, held: this.engine.available(), frame: this.engine.frameSize, gen: this.gen }, ch.map((x) => x.buffer));
  }
  pump() {
    if (!this.engine) return;
    const dragging = performance.now() - this.lastParamAt < 250;
    const starved = performance.now() < this.starvedUntil;
    const water = (starved ? WATER_STARVED : dragging ? WATER_DRAGGING : this.cushion ? WATER_CUSHION : WATER_SECONDS) * this.opts.sampleRate;

    // Feed input: in small pieces, processing each piece right away. Feeding everything at once would make a single pump produce seconds of output when slowed down.
    // This function only runs when a message arrives (mostly the ack, every 4 quanta ≈ 11 ms), so it loops until enough has been fed.
    const enough = water + 4096;
    while (this.pendingIn.length && this.engine.available() < enough) {
      // while the pitch is gliding, feed frame by frame and move one step before each frame
      const gliding = this.glideStep();
      const chunks = this.pendingIn[0], total = chunks[0].length, take = Math.min(total, gliding ? this.engine.analysisHop : Math.max(1024, this.engine.analysisHop * 2));
      for (let c = 0; c < this.engine.channels; c++) this.engine.push(c, chunks[c] || chunks[c & 1], take);
      if (take >= total) this.pendingIn.shift();
      else this.pendingIn[0] = chunks.map((x) => x.subarray(take));
      this.engine.pump();
    }
    if (this.opts.inputDone && !this.pendingIn.length && !this.tailPushed) {
      // end of source: pad with zeros until what the last samples produce has left the engine (see tailPadding in engine/pro-engine-base.js)
      const pad = new Float32Array(this.engine.tailPadding);
      for (let c = 0; c < this.engine.channels; c++) this.engine.push(c, pad, pad.length);
      this.tailPushed = true;
      this.engine.pump();
    }

    // send output: until the water level is full or the engine is empty
    while (this.postedOut - this.ackedOut <= water) {
      const n = Math.min(this.engine.available(), BATCH);
      if (n <= 0) {
        if (this.tailPushed && this.engine.queuedInput < this.engine.analysisHop && !this.drained) { this.drained = true; this.post([], true); }
        break;
      }
      const ch = [];
      for (let c = 0, nc = this.engine.outChannels || this.engine.channels; c < nc; c++) ch.push(this.engine.read(c, n));
      this.postedOut += n;
      this.post(ch, false);
    }
    // When held back by the water level, the engine may have consumed input without sending audio; consumption is only reported with output messages,
    // so without this message the worklet would think input is still "in flight", stop feeding, and the engine would starve.
    if (this.engine.consumedIn > this.reportedConsumed) this.post([], false);
  }
  handle(d) {
    if (!d || !d.type) return;
    switch (d.type) {
      case "init":
        this.opts = {
          port: d.port, sampleRate: d.sampleRate, channels: d.channels, tempo: d.tempo, pitchSemitones: d.pitchSemitones,
          formantSt: d.formantSt || 0, formantPreserve: !!d.formantPreserve, formantEnabled: d.formantEnabled !== false,
          formantStrength: d.formantStrength != null ? d.formantStrength : 1, inputDone: false,
        };
        if (d.wasm) useProWasm(d.wasm);
        d.port.onmessage = (e) => this.guarded(e.data);
        this.warmUp();
        this.engine = null;            // other options (sample rate, channels): never an engine kept from before
        this.reset();
        break;
      case "ack":
        if (typeof d.played === "number") this.ackedOut = Math.max(this.ackedOut, d.played);
        break;
      case "in":
        if (this.engine) {
          // a different kind of source (4 channels = with the vocal stem; 2 channels = normal): swap in the matching engine right after a reset, before any sample is processed
          const want = d.chunks.length >= 4;
          if (want !== this.dualNow && !this.pendingIn.length && this.engine.consumedIn === 0) { this.dualNow = want; this.buildEngine(); }
          this.pendingIn.push(d.chunks);
        }
        break;
      case "inputDone":
        if (this.opts) this.opts.inputDone = true;
        break;
      case "params":
        if (!this.engine) break;
        // Parameter change while running: no rendered audio is discarded (discarding = skipping part of the source) and there is no fade; the engine's output is continuous across the change
        if (d.tempo != null || d.pitchSemitones != null) {
          // boundary: sent + already rendered in the engine + the half window still overlapping in the synthesis window (converted to output samples with the old pitch ratio)
          const at = this.postedOut + this.engine.available() + Math.round(this.engine.frameSize / 2 / this.ratios()[1]);
          if (d.tempo != null) this.opts.tempo = d.tempo;
          if (d.pitchSemitones != null) this.opts.pitchSemitones = d.pitchSemitones;      // only record the pitch target; pump glides to it
          if (d.tempo != null) this.engine.setRatios(...this.ratios());
          this.opts.port.postMessage({ type: "rate", at, tempo: this.opts.tempo, pitchSemitones: this.opts.pitchSemitones, gen: this.gen });
        }
        if (d.formantSt != null) { this.opts.formantSt = d.formantSt; this.engine.setFormantSemitones(d.formantSt); }
        if (d.formantPreserve != null) { this.opts.formantPreserve = !!d.formantPreserve; this.engine.setFormantPreserve(d.formantPreserve); }
        if (d.formantEnabled != null) { this.opts.formantEnabled = !!d.formantEnabled; this.engine.setFormantEnabled(d.formantEnabled); }
        if (d.formantStrength != null) { this.opts.formantStrength = d.formantStrength; this.engine.setFormantStrength(d.formantStrength); }
        // the parameters that come right after a song change / seek (the new song's multiplier) do not count as "turning a knob": the buffer is empty then and needs to fill, not respond fast
        if ((d.tempo != null || d.pitchSemitones != null || d.formantSt != null || d.formantEnabled != null || d.formantPreserve != null) && performance.now() - this.resetAt > 300) this.lastParamAt = performance.now();
        break;
      case "cushion":
        this.cushion = !!d.on;
        break;
      case "starved":
        this.starvedUntil = performance.now() + 6000;
        break;
      case "reset":
        this.gen = d.gen || 0;
        if (this.opts) this.reset();
        break;
      case "gen":
        this.gen = d.gen || 0;
        break;
    }
    this.pump();
  }
  guarded(d) {
    try { this.handle(d); }
    catch (err) {
      try { this.opts && this.opts.port && this.opts.port.postMessage({ type: "dbgErr", msg: "worker: " + String((err && err.stack) || err) }); } catch (_) {}
      throw err;
    }
  }
}
new RenderLoop().boot();
