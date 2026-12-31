// player.js — playback: the playback chain lives in audio/ (audio/stretch-worklet.js plays on the audio thread, audio/render-worker.js runs
// the phase vocoder in a Worker); this wraps it into a "play a song" object. Tempo / pitch / formant all happen in the engine, and changing parameters never interrupts the sound.
//
//   const p = new Player();
//   await p.init();                       // must be called inside a user tap (mobile browsers need a tap before they make sound)
//   p.load([L, R]);  p.setParams({ tempo, pitchSemitones, formantEnabled, formantSt });  p.play();
//   p.onprogress = (sec, at, timing) => …;  p.onended = () => …;      // timing = { rate, next } (for the metronome, see stretch-worklet.js)
//
// Output: worklet (loudness levelling → compressor → output limiter) → EQ (pre-attenuation + filters for 5 or 10 bands) → balance → fade in/out (fade) → spectrum (analyser)
//       → the final limiter (out-limiter, where the metronome's clicks join too) → mute switch (mute, for tests; the spectrum still moves when muted) → speakers.
//       The metronome's clicks (clickBus) skip the EQ and spectrum but go through the final limiter: added after every limiter, they would exceed 1 when they coincide with a loud drum (clipping distortion).
// Export does not use this graph: it streams through stems/stem-stream.js (see ui/exporter.js).
import { EQ_FREQS, EQ_Q, EQ_FULL_FREQS, eqType, eqPreamp, balanceGains, decodeWhole, releaseBuffers, stereoOf } from "../core.js";
const ASSET_VER = 2;                     // the URLs of the worklet / worker / wasm carry this version (change it whenever they change, so browsers do not use stale cached files)

const FADE_IN = 0.07, FADE_OUT = 0.06, FADE_START = 0.012;     // seconds: fade-in on resume, fade-out on pause, fade-in when playing from the start

export class Player {
  constructor() {
    // for debug info: underruns (total time, count), buffer; the deepest gain reduction of the two limiters (dB, 0 = none), the peak entering the final one (dBFS); since the last takeMeters()
    this.stats = { under: 0, underTotal: 0, underEvents: 0, lastUnderAt: 0, bufMs: 0, minBufMs: Infinity, backlog: 0 };
    this.meters = { limIn: 0, limOut: 0, peak: -Infinity, outHits: 0 };
    this.comp = null; this.preGain = 1;
    this.ctx = null; this.node = null; this.worker = null; this.wasm = null;
    this.mute = null; this.analyser = null; this.scope = null; this.clickBus = null;
    this.eq = { on: false, gains: EQ_FREQS.map(() => 0), freqs: EQ_FREQS, q: EQ_Q }; this.balance = 0;
    this.filters = null; this.preamp = null; this.balL = null; this.balR = null;
    this.params = { tempo: 1, pitchSemitones: 0, formantEnabled: true, formantPreserve: false, formantSt: 0 };
    this.length = 0;                       // the current song's length (samples)
    this.position = 0;                     // playhead (seconds, on the song's own timeline)
    this.playing = false;
    this.restarts = 0;
    this.onprogress = null; this.onended = null; this.onerror = null;
    this._jump = 0;                       // jump number (load, seek): echoed back with the playback thread's progress, so stale progress from before a jump is ignored
  }
  get sampleRate() { return this.ctx ? this.ctx.sampleRate : 48000; }
  get duration() { return Math.max(this.length, this.expected || 0) / this.sampleRate; }   // when only the start is loaded: use the estimated full length
  /** a seek landed in a part of the song that is not decoded yet: silent, and the position stands, until that part arrives (see seek) */
  get waitingForSeek() { return this._pendingSeek != null; }

  /**
   * Open the sound card and build the audio graph, once. Calls made while it is being built wait for the same build (none returns before the playback node exists).
   * If building fails (the playback module cannot be loaded), everything is closed again, so a later call starts afresh.
   */
  init() {
    if (this.ctx && this.ctx.state !== "running") this.ctx.resume().catch(() => {});
    if (!this._building) this._building = this._build().catch((err) => {
      const ctx = this.ctx;
      this._building = null; this._unwatch(); this.ctx = this.node = null;
      try { const p = ctx && ctx.close(); if (p && p.catch) p.catch(() => {}); } catch { /* already closed */ }
      this._err("The audio output could not be started. Please try again.");
      throw err;
    });
    return this._building;
  }
  async _build() {
    // iOS: with the silent switch on, Web Audio is silent by default too; declaring a "playback" audio session makes it ignore the switch
    try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch {}
    const Ctx = window.AudioContext || window.webkitAudioContext;
    // for tests: ?rate=96000 in the URL opens the sound card at this sample rate (reproduces high-sample-rate problems on 44.1 / 48 kHz machines)
    const rate = +new URLSearchParams(location.search).get("rate");
    let ctx;
    try { ctx = new Ctx(rate >= 8000 && rate <= 192000 ? { latencyHint: "playback", sampleRate: rate } : { latencyHint: "playback" }); }
    catch { ctx = new Ctx({ latencyHint: "playback" }); }
    // the sound card runs above 48 kHz (88.2 / 96 / 192 kHz on external interfaces): reopen at 48 kHz and let the browser convert at the output (see playRateFor)
    if (!rate && ctx.sampleRate > MAX_PLAY_RATE) {
      let c48 = null;
      try { c48 = new Ctx({ latencyHint: "playback", sampleRate: MAX_PLAY_RATE }); } catch { /* setting the sample rate is not allowed (very old browsers): use the sound card's */ }
      if (c48) { try { const p = ctx.close(); if (p && p.catch) p.catch(() => {}); } catch {} ctx = c48; }
    }
    ctx.resume().catch(() => {});          // resume within the same call stack as the tap (iOS requires it)
    this.ctx = ctx;
    await ctx.audioWorklet.addModule(new URL(`../../audio/stretch-worklet.js?v=${ASSET_VER}`, import.meta.url));
    try {
      const res = await fetch(new URL(`../../engine/pro-engine.wasm?v=${ASSET_VER}`, import.meta.url));
      if (res.ok) this.wasm = await res.arrayBuffer();
    } catch { /* no wasm available: the render thread uses the JS implementation itself */ }
    this.mute = ctx.createGain();
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;                 // a window of about 43 ms: the waveform keeps up with drum hits
    this.analyser.smoothingTimeConstant = 0;      // smoothing is done in aurora.js / glow.js (fast attack, slow release); the spectrum is only read a dozen times a second, so the analyser does no smoothing here (see freqAt in spectrum.js)
    // EQ → balance → fade → spectrum → final limiter (where the metronome joins). Loudness levelling is done earlier, in the playback thread (setGain)
    this.preamp = ctx.createGain();
    // the filters are built and chained for the largest set (10 bands); how many are in use and at which frequencies is configured in _applyEq (unused ones are 0 dB peaking = pass-through)
    this.filters = EQ_FULL_FREQS.map(() => { const b = ctx.createBiquadFilter(); b.type = "peaking"; b.gain.value = 0; return b; });
    this._eqShape = "";
    const split = ctx.createChannelSplitter(2), merge = ctx.createChannelMerger(2);
    this.balL = ctx.createGain(); this.balR = ctx.createGain();
    this.scope = ctx.createAnalyser();            // for the scrolling waveform: time domain only, with a longer window (survives a few dropped frames)
    this.scope.fftSize = 8192;
    this.clickBus = ctx.createGain();
    this.fade = ctx.createGain();                 // very short fade-out / fade-in on pause / play (see play / pause); placed before the analyser so the waveform on screen follows it
    let tail = this.preamp;
    for (const b of this.filters) tail = tail.connect(b);
    tail.connect(split);
    split.connect(this.balL, 0); split.connect(this.balR, 1);
    this.balL.connect(merge, 0, 0); this.balR.connect(merge, 0, 1);
    this.outLim = new AudioWorkletNode(ctx, "out-limiter", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: "explicit" });
    this.outLim.port.onmessage = (e) => { const d = e.data || {}, m = this.meters, gr = -20 * Math.log10(Math.max(1e-6, d.g || 1)), pk = 20 * Math.log10(Math.max(1e-9, d.peak || 0));
      if (gr > m.limOut) m.limOut = gr; if (pk > m.peak) m.peak = pk; if (gr > 0.1) m.outHits++; };
    merge.connect(this.fade).connect(this.analyser).connect(this.outLim).connect(this.mute).connect(ctx.destination);
    this.fade.connect(this.scope);
    this.clickBus.connect(this.outLim);
    this._applyEq(true); this._applyBalance(true);
    if (Player.muted) this.mute.gain.value = 0;
    this.node = new AudioWorkletNode(ctx, "stretch-processor", {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
      processorOptions: { channels: 2, ...this.params, comp: !!(this.comp && this.comp.on), compParams: this.comp || undefined, preGain: this.preGain },
    });
    this.node.port.onmessage = (e) => this._onMsg(e.data || {});
    if (this.quiet) this.node.port.postMessage({ type: "params", quiet: true });
    if (this.cushion) this.node.port.postMessage({ type: "params", cushion: true });       // "nobody is watching" was said before this was built
    this.node.onprocessorerror = () => this._err("The audio thread encountered an error. Please reload the page.");
    this.node.connect(this.preamp);
    this._spawnWorker();
    // back after the system suspended the sound (a call, going to the background, Bluetooth disconnecting): carry on playing
    // only retry on its own while visible. Being stopped in the background usually means another app's sound interrupted it; demanding the audio right away would take it back from that app,
    // so the background case is left to MediaControls.resume (platform/media-controls.js): carry on when the app says "the interruption ended", when back in the foreground, or when play is pressed on the lock screen
    ctx.onstatechange = () => { if (ctx.state === "suspended" && this.playing && document.visibilityState === "visible") ctx.resume().catch(() => {}); };
    this._onVisible = () => { if (document.visibilityState === "visible" && this.playing && ctx.state !== "running") ctx.resume().catch(() => {}); };
    document.addEventListener("visibilitychange", this._onVisible);
  }
  /** stop listening to the page and the sound card (the player is being closed) */
  _unwatch() {
    if (this._onVisible) { document.removeEventListener("visibilitychange", this._onVisible); this._onVisible = null; }
    if (this.ctx) this.ctx.onstatechange = null;
    clearTimeout(this._respawnTimer); this._respawnTimer = 0;
  }

  _spawnWorker() {
    if (this.worker) this.worker.terminate();
    const w = new Worker(new URL(`../../audio/render-worker.js?v=${ASSET_VER}`, import.meta.url), { type: "module" });
    w.onerror = () => {
      // The render thread died: rebuild it (the worklet then starts again from the position being heard, as after a seek), at most 3 times.
      // A broken thread can raise an error on every message it is sent: it is stopped at the first one, so one failure counts once and schedules one rebuild
      w.onerror = null; w.terminate();
      if (this.worker !== w) return;
      if (++this.restarts <= 3) this._respawnTimer = setTimeout(() => { this._respawnTimer = 0; if (this.ctx && this.node && this.worker === w) this._spawnWorker(); }, 300);
      else this._err("The render thread failed repeatedly. Please reload the page.");
    };
    const ch = new MessageChannel();
    w.postMessage({ type: "init", port: ch.port2, sampleRate: this.ctx.sampleRate, channels: 2, ...this.params, wasm: this.wasm }, [ch.port2]);
    this.node.port.postMessage({ type: "workerPort", port: ch.port1 }, [ch.port1]);
    this.worker = w;
  }

  /**
   * Load a song (one Float32Array per channel: two channels at the player's sample rate, mono songs duplicated into two). Paused after loading. It is first packed to 16 bits (in chunks so the UI does not stall, see pack16) and then handed to the playback thread, hence await;
   * returns false = something else was loaded while packing (this song is void)
   */
  async load(channels, { partial = false, expected = 0 } = {}) {
    const gen = (this._loadGen = (this._loadGen || 0) + 1);
    const packed = await pack16(channels);
    if (gen !== this._loadGen) return false;
    this.paged = null; this.loop = null;
    this.length = packed.channels[0].length;
    this.partial = partial; this.expected = partial ? expected : 0; this._pendingSeek = null;
    this.position = 0;
    this.playing = false;
    this.restarts = 0;
    this._stopNow();                                // the previous song still fading out: stop it outright
    this.node.port.postMessage({ type: "load", channels: packed.channels, scale: packed.scale, partial, jump: ++this._jump }, packed.buffers);
    return true;
  }
  /**
   * About to change songs while the new one is not decoded yet: drop the current song from the playback thread (after the pause fade-out has finished, or it ticks).
   * if the new song was loaded meanwhile (decoded fast / pre-decoded long ago), leave it alone
   */
  unload() {
    if (!this.node) return;
    const gen = this._loadGen || 0, paged = this._pagedGen || 0;
    setTimeout(() => {
      if ((this._loadGen || 0) !== gen || (this._pagedGen || 0) !== paged || this.playing) return;
      this.paged = null; this.length = 0; this.partial = false; this.expected = 0; this._pendingSeek = null;
      this.node.port.postMessage({ type: "unload" });
    }, FADE_OUT * 1000 + 40);
  }
  /**
   * Long MP3s play in pages (a source from player/audio/chunked.js): the playback thread asks for missing pages, which are decoded here and sent. The whole song is never in memory
   * source = { length, getPage(i) → Promise<[L, R]> }; PAGE = samples per page
   */
  loadPaged(source, size) {
    this._loadGen = (this._loadGen || 0) + 1;      // the previous song still being packed: void
    this.length = source.length; this.position = 0; this.playing = false; this.restarts = 0; this.loop = null;
    this.partial = false; this.expected = 0; this._pendingSeek = null;
    this._stopNow();
    const gen = (this._pagedGen = (this._pagedGen || 0) + 1);
    this.paged = { source, gen };
    this.node.port.postMessage({ type: "loadPaged", length: source.length, size, gen, nch: source.channels === 4 ? 4 : 2, jump: ++this._jump });
  }
  _sendPage(i, gen, tries = 0) {
    const P = this.paged;
    if (!P || P.gen !== gen) return;
    P.source.getPage(i).then((ch) => {
      if (!this.paged || this.paged.gen !== gen) return;
      const copy = ch.map((c) => new Float32Array(c));            // the source still caches this page: send a copy (keep the original, so seeking back needs no re-decoding)
      this.node.port.postMessage({ type: "page", i, gen, channels: copy }, copy.map((c) => c.buffer));
    }, () => {
      if (tries < 3) { setTimeout(() => this._sendPage(i, gen, tries + 1), 400); return; }
      // this page cannot be decoded: say so and play it as silence. Waiting for it would hold the song in place for good: no sound, and never reaching its end
      this._err("Part of this song could not be decoded");
      if (!this.paged || this.paged.gen !== gen) return;
      const size = P.source.pageSize, n = Math.max(0, Math.min(size, P.source.length - i * size)), copy = [new Float32Array(n), new Float32Array(n)];
      this.node.port.postMessage({ type: "page", i, gen, channels: copy }, copy.map((c) => c.buffer));
    });
  }
  /**
   * A long song was playing with only its start decoded (partial) and the whole song is now decoded: switch to it and carry on playing (no restart).
   * if a seek landed in the not-yet-decoded part meanwhile: remember it and jump there once switched
   */
  async extend(channels) {
    if (!this.node || !this.partial) return;
    const gen = this._loadGen, packed = await pack16(channels);
    if (gen !== this._loadGen || !this.partial) return;            // songs changed while packing
    this.length = packed.channels[0].length; this.partial = false; this.expected = 0;
    this.node.port.postMessage({ type: "extend", channels: packed.channels, scale: packed.scale }, packed.buffers);
    if (this._pendingSeek != null) { const s = this._pendingSeek; this._pendingSeek = null; this.seek(s); }
  }
  /**
   * The whole song failed to decode while only its start was playing (partial): the start becomes the whole song, so playback ends there (onended) instead of waiting forever.
   * a seek waiting in the part that will never arrive lands near the end of the start instead
   */
  endPartial() {
    if (!this.node || !this.partial) return;
    this.partial = false; this.expected = 0;
    const s = this._pendingSeek; this._pendingSeek = null;
    this.node.port.postMessage({ type: "final" });
    if (s != null) this.seek(Math.max(0, Math.min(s, this.length / this.sampleRate - 0.5)));
  }
  // Play / pause is not an abrupt cut: the volume glides up / down over a few tens of ms (a hard cut ticks and sounds jarring).
  // When playing from the start the fade-in is only a dozen ms (just enough to avoid a tick), so the first drum hit is not swallowed.
  play() {
    if (!this.node || !this.length) return;
    if (this.ctx.state !== "running") this.ctx.resume().catch(() => {});
    const g = this.fade.gain, now = this.ctx.currentTime, wasPlaying = this.playing;
    this.playing = true;
    const fadingOut = !!this._pauseTimer;           // pause was pressed a moment ago and its fade-out is still sounding
    clearTimeout(this._pauseTimer); this._pauseTimer = 0;
    if (!wasPlaying) {                              // play called again while already playing (dragging the progress bar): no new fade-in
      g.cancelScheduledValues(now);
      g.setValueAtTime(fadingOut ? g.value : Math.min(g.value, 0.0001), now);      // back up from where the fade-out had got to, not from silence (a jump down would tick)
      g.linearRampToValueAtTime(1, now + (this.position < 0.05 ? FADE_START : FADE_IN));
    }
    if (this._pendingSeek == null) this.node.port.postMessage({ type: "play" });     // waiting for the whole song to decode (seeked further in): stay silent and play once switched
  }
  pause() {
    const wasPlaying = this.playing;
    this.playing = false;
    if (!this.node) return;
    if (!wasPlaying || this.ctx.state !== "running") { this._stopNow(); return; }
    const g = this.fade.gain, now = this.ctx.currentTime;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(0, now + FADE_OUT);
    clearTimeout(this._pauseTimer);
    this._pauseTimer = setTimeout(() => { this._pauseTimer = 0; if (!this.playing) this.node.port.postMessage({ type: "pause" }); }, FADE_OUT * 1000 + 15);
  }
  _stopNow() { clearTimeout(this._pauseTimer); this._pauseTimer = 0; if (this.node) this.node.port.postMessage({ type: "pause" }); }
  seek(sec) {
    if (!this.node || !this.length) return;
    if (this.partial && sec * this.sampleRate > this.length - this.sampleRate) {      // not decoded that far yet: wait at that position and jump once decoded
      this._pendingSeek = sec; this.position = sec;
      this.node.port.postMessage({ type: "pause" });                                // silent while waiting (otherwise it would keep playing the start)
      if (this.onseek) this.onseek(sec);
      return;
    }
    this._pendingSeek = null;                       // a seek that was waiting for the undecoded part is replaced by this one
    const pos = Math.max(0, Math.min(this.length - 1, Math.round(sec * this.sampleRate)));
    this.position = pos / this.sampleRate;
    this.node.port.postMessage({ type: "seek", pos, jump: ++this._jump });
    if (this.onseek) this.onseek(this.position);
    if (this.playing) this.node.port.postMessage({ type: "play" });
  }
  /**
   * Loop range (seconds): after b, continue from a (done in the playback thread, no gap at the seam). No arguments = cancel. Cancelled automatically on song change.
   * if playback is just past b (the out point was just pressed) it jumps back to a right away; when far away it does not (seek yourself)
   */
  setLoop(a = null, b = null) {
    const on = Number.isFinite(a) && Number.isFinite(b) && b > a;
    this.loop = on ? { a, b } : null;
    if (this.node) this.node.port.postMessage(on ? { type: "loop", a: a * this.sampleRate, b: b * this.sampleRate } : { type: "loop" });
  }
  /** engine parameters: tempo, pitchSemitones, formantEnabled, formantPreserve, formantSt (only the changed ones are sent) */
  setParams(p) {
    const diff = {};
    for (const k of Object.keys(this.params)) if (p[k] != null && p[k] !== this.params[k]) diff[k] = this.params[k] = p[k];
    if (this.node && Object.keys(diff).length) this.node.port.postMessage({ type: "params", ...diff });
  }
  /** loudness levelling gain (linear): applied in the playback thread before the compressor and limiter (see preGain in stretch-worklet.js), gliding over about 30 ms */
  setGain(g) { this.preGain = g > 0 ? g : 1; if (this.node) this.node.port.postMessage({ type: "params", preGain: this.preGain }); }
  setMuted(on) { if (this.mute) this.mute.gain.value = on ? 0 : 1; }
  /** buffer more (page in the background, right after returning): the render thread being squeezed a little late will not cause dropouts */
  setCushion(on) { on = !!on; if (on === this.cushion) return; this.cushion = on; if (this.node) this.node.port.postMessage({ type: "params", cushion: on }); }
  /** nobody is watching progress (page in the background, metronome off): the playback thread reports less often */
  setQuiet(on) { on = !!on; if (on === this.quiet) return; this.quiet = on; if (this.node) this.node.port.postMessage({ type: "params", quiet: on }); }
  /** compressor: { on, thresholdDb, ratio, kneeDb, attackMs, releaseMs, makeupDb } (at the playback thread's output, with a limiter after it as a safety net) */
  setComp(cfg) {
    this.comp = { ...cfg };
    if (this.node) this.node.port.postMessage({ type: "params", comp: !!cfg.on, compParams: cfg });
  }
  /**
   * EQ: { on, gains: dB per band, freqs: frequency per band (omitted = the 5-band ones), q }.
   * when off every band is 0 dB (the filters stay in the chain, so there is no click)
   */
  setEq({ on, gains, freqs = EQ_FREQS, q = EQ_Q }) { this.eq = { on: !!on, gains: [...gains], freqs, q }; this._applyEq(false); }
  _applyEq(now) {
    if (!this.filters) return;
    const { freqs, q } = this.eq, n = Math.min(freqs.length, this.filters.length);
    const t = this.ctx.currentTime, g = this.eq.on ? this.eq.gains : this.eq.gains.map(() => 0);
    const set = (param, v) => (now ? (param.value = v) : param.setTargetAtTime(v, t, 0.03));
    // a different set of bands (5 ↔ 10): reconfigure every filter's type, frequency and Q (only when switching; turning gains never touches this)
    const shape = `${freqs.join(",")}|${q}`;
    if (shape !== this._eqShape) {
      this._eqShape = shape;
      this.filters.forEach((b, i) => {
        b.type = i < n ? eqType(i, n) : "peaking";
        b.frequency.value = Math.min(i < n ? freqs[i] : 1000, this.ctx.sampleRate * 0.45);
        b.Q.value = q;
      });
    }
    this.filters.forEach((b, i) => set(b.gain, i < n ? g[i] || 0 : 0));
    set(this.preamp.gain, Math.pow(10, eqPreamp(g) / 20));
  }
  /** balance: -1 left channel only, 0 unchanged, 1 right channel only */
  setBalance(b) { this.balance = Math.max(-1, Math.min(1, +b || 0)); this._applyBalance(false); }
  /**
   * Declare the "playback" audio session once more, for real. WebKit plays sound in a process of its own; when the system restarts that process, the new one starts with the
   * "ambient" session, which iOS silences as soon as the app is left (and with the silent switch), while the page still counts as "playback": assigning the same value again does nothing
   * (WebKit bug 323104). Going through "auto" within one step makes it send the session again, without "ambient" in between.
   * Only when there is a reason (see media-controls.js): on a healthy session it could move AirPlay or Bluetooth output for a moment
   */
  renewSession() {
    try { if (navigator.audioSession) { navigator.audioSession.type = "auto"; navigator.audioSession.type = "playback"; } } catch { /* the browser does not allow it */ }
  }
  _applyBalance(now) {
    if (!this.balL) return;
    const g = balanceGains(this.balance), t = this.ctx.currentTime;
    if (now) { this.balL.gain.value = g.left; this.balR.gain.value = g.right; }
    else { this.balL.gain.setTargetAtTime(g.left, t, 0.03); this.balR.gain.setTargetAtTime(g.right, t, 0.03); }
  }
  /**
   * Stop the threads and close the sound card: the export panel's preview player when it is no longer needed, and the main player when its sound card
   * cannot be brought back (see reviveAudio in playback.js). After this, init() opens a new sound card and the song has to be loaded again
   */
  destroy() {
    this._unwatch(); this._building = null;
    try { if (this.worker) this.worker.terminate(); } catch {}
    try { if (this.node) this.node.disconnect(); } catch {}
    try { const p = this.ctx && this.ctx.close(); if (p && p.catch) p.catch(() => {}); } catch {}
    clearTimeout(this._pauseTimer); this._pauseTimer = 0;
    this.worker = this.node = this.ctx = null; this.playing = false; this.length = 0; this.paged = null; this.partial = false; this.expected = 0; this._pendingSeek = null;
  }

  /** decode to the player's sample rate, returns the channels (Float32Array) */
  async decode(file) {
    const buf = await decodeWhole(this.ctx, file);
    // Use the two channels from the decode result directly without another copy: a 7½-minute song is 170 MB per copy (48 kHz, two channels, float);
    // no copy here: a copy would double memory during the seconds of a song change, which is exactly when iPhone's system kills the web process.
    // the data is only read afterwards (packed to 16 bits, waveform, BPM), never transferred away
    // surround files are folded down to stereo in those same two blocks (see stereoOf in core.js)
    return stereoOf(buf);
  }

  _onMsg(d) {
    if (d.type === "free") { releaseBuffers((d.buffers || []).map((b) => ({ buffer: b }))); return; }      // old songs the playback thread no longer needs: free the memory right away
    if (d.type === "progress") {
      const stale = d.jump != null && d.jump !== this._jump;      // sent before the jump (position and speed are stale)
      if (d.srcPosIn != null && this._pendingSeek == null && !stale) this.position = Math.min(d.srcPosIn, this.length) / this.sampleRate;
      // for debug info: underruns (the playback thread starved and padded this many ms of silence), ms left in the buffer, and the lowest it has been recently
      // (the playback thread's underrun count resets on load / seek: if it got smaller it was reset, so count on from 0)
      const st = this.stats, prev = (d.under || 0) >= st.under ? st.under : 0;
      if (d.under > prev) { st.underEvents++; st.underTotal += d.under - prev; st.lastUnderAt = performance.now(); }
      st.under = d.under || 0; st.bufMs = d.bufMs || 0; st.backlog = d.backlog || 0;
      if (d.lim != null) { const gr = -20 * Math.log10(Math.max(1e-6, d.lim)); if (gr > this.meters.limIn) this.meters.limIn = gr; }
      if (this.playing && d.primed !== false && st.bufMs < st.minBufMs) st.minBufMs = st.bufMs;
      // d.at = the sound-card clock time of this position (seconds); timing = the speed at the moment being heard and the upcoming speed changes (see progress in stretch-worklet.js).
      // a seek not yet in effect reports the old position's speed: treat it as not moving (the new position only sounds once the buffer has filled)
      const timing = d.rate != null ? this._pendingSeek == null ? { rate: d.rate, next: d.next || [], pos: Number.isFinite(d.heard) ? d.heard / this.sampleRate : null } : { rate: 0, next: [], pos: null } : null;
      if (this.onprogress && !stale) this.onprogress(this.position, d.at, timing);
    } else if (d.type === "needPage") {
      this._sendPage(d.i, d.gen);
    } else if (d.type === "ended") {
      if (d.jump != null && d.jump !== this._jump) return;       // sent before the last seek or song change: that ending no longer applies
      this.playing = false;
      this.position = this.duration;
      if (this.onended) this.onended();
    } else if (d.type === "dbgErr") console.warn("worklet:", d.msg);
  }
  _err(msg) { if (this.onerror) this.onerror(msg); else console.error(msg); }
  /** restart the debug info's "lowest buffer so far" */
  resetStats() { this.stats.minBufMs = Infinity; this.stats.underEvents = 0; this.stats.underTotal = 0; this.meters.outHits = 0; }
  /** debug info: how many dB each of the two limiters reduced since last asked, and the peak entering the final one; reset after reading (outHits is not cleared; tapping the debug box clears it) */
  takeMeters() { const m = { ...this.meters }; Object.assign(this.meters, { limIn: 0, limOut: 0, peak: -Infinity }); return m; }
}
/**
 * Sample rate used for playback: with the sound card above 48 kHz, run at 48 kHz (same for playback, preview and export, see deviceRate in exporter.js).
 * Songs are almost all 44.1 / 48 kHz; playing at 96 kHz adds nothing but doubles the memory of a decoded song
 * and switches the engine to its 96 kHz tier (8192-point window), more than twice the time. Tests with ?rate=… in the URL are exempt
 */
export const MAX_PLAY_RATE = 48000;
export const playRateFor = (deviceRate) => (deviceRate > MAX_PLAY_RATE ? MAX_PLAY_RATE : deviceRate);
/**
 * Pack the whole song to 16 bits before handing it to the playback thread (decoded 32-bit float is 23 MB a minute; this halves it, and the whole song in memory is the largest block).
 * Scale by the song's peak before quantising: peaks above 0 dBFS (common when decoding loud masters) are not clipped, and the quantisation error stays more than 96 dB below the peak.
 * The playback thread multiplies by scale again when feeding the engine (see _copy in stretch-worklet.js). Mono: both channels share one copy
 */
export async function pack16(channels) {
  const src = channels.slice(0, channels.length >= 4 ? 4 : 2);                      // 4 channels = a source with the vocal stem (see player/stems/stem-play.js)
  const STEP = 1 << 20;                                                              // about a million samples per step (a few ms on a computer): packing a seven-minute song in one go takes nearly 0.1 s and the UI would stall
  let peak = 0;
  for (const ch of src) for (let s = 0; s < ch.length; s += STEP) {
    const e = Math.min(ch.length, s + STEP);
    for (let i = s; i < e; i++) { const a = ch[i] < 0 ? -ch[i] : ch[i]; if (a > peak) peak = a; }
    if (e < ch.length) await yieldMain();
  }
  const scale = (peak > 0 ? peak : 1) / 32767, k = 1 / scale, out = [];
  for (const ch of src) {
    const q = new Int16Array(ch.length);
    for (let s = 0; s < ch.length; s += STEP) {
      const e = Math.min(ch.length, s + STEP);
      for (let i = s; i < e; i++) q[i] = Math.round(ch[i] * k);
      if (e < ch.length) await yieldMain();
    }
    out.push(q);
  }
  return { channels: out.length >= 2 ? out : [out[0], out[0]], scale, buffers: out.map((q) => q.buffer) };
}
/** let the main thread breathe, then continue right away. Not setTimeout: in the background timers are throttled to once a second, and an automatic song change in the background would wait over ten seconds */
function yieldMain() { return new Promise((resolve) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); resolve(); }; c.port2.postMessage(0); }); }
/** for tests: mute every player (including ones created later) */
Player.muted = false;
