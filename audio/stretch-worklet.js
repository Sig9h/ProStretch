// stretch-worklet.js — the AudioWorklet playback processors
//
// The engine does not run here. "stretch-processor" does three things: feeds the song in blocks to the render thread (render-worker.js),
// plays the rendered audio on the audio clock, and runs the output through the pre-gain, the compressor and the limiter.
// The feed is governed by "input in flight" (samples fed but not yet consumed by the engine), so the render thread's queue is bounded.
// "out-limiter", at the end of this file, is the last stage of the player's output.
//
// stretch-processor is created with processorOptions { channels, tempo, pitchSemitones, formantSt, formantPreserve, formantEnabled, formantStrength,
// comp, compParams, preGain }, each meaning what it means in "params" below.
//
// Message protocol (main thread → stretch-processor):
//   {type:"workerPort", port}                   MessagePort to the render thread. Another one while a song is under way = the main thread replaced a render thread that died:
//                                               a new round starts at the position being heard, exactly as a seek there does
//   {type:"loop", a, b}        loop range (samples): after b, continue from a, without a gap or an engine reset; no a / b = cancel. Cancelled automatically on load and song change
//   {type:"load", channels:[Float32Array | Int16Array,...], scale?, partial?, jump?}  load a file (partial = only the start, the whole song is still decoding; at its end wait instead of treating it as finished)
//     Int16Array: packed to 16 bits by the main thread (half the memory, see pack16 in player/audio/player.js); sample value = integer × scale
//     four channels = [rest L, rest R, vocals L, vocals R], a song with its vocal stem (the render thread gives the vocals their own engine)
//   {type:"unload"}                             drop the loaded song (while the next one is still decoding on a song change, so two songs never sit in memory at once)
//   {type:"extend", channels, scale?}           the whole song is decoded: switch to it (its start matches the partial start sample for sample; playback continues, no restart)
//   {type:"final"}                              the whole song could not be decoded: the partial start is all there is (its end is the song's end)
//   {type:"loadPaged", length, size, gen, nch?, jump?}  long songs arrive in pages (player/audio/chunked.js): only the pages near the playhead (and near a loop's in point) are kept here;
//                                               a missing page is requested with "needPage". nch = 4: the pages have the four channels described under "load"
//   {type:"page", i, gen, channels}             a requested page (page i = samples [i·size, (i+1)·size)); gen = the gen of the loadPaged it belongs to (a page of an earlier song is dropped)
//   {type:"play"} / {type:"pause"}
//   {type:"seek", pos, jump?}                   jump to input position pos (samples). jump (also sent with load and loadPaged) = the main thread's number for this jump, echoed back with progress
//                                               and ended: the one or two stale messages sent before the jump and arriving after it are recognised and ignored by the main thread
//   {type:"params", tempo?, pitchSemitones?, formantSt?, formantPreserve?, formantEnabled?, formantStrength?, comp?, compParams?, preGain?, quiet?, cushion?}
//     tempo … formantStrength go on to the render thread (its "params"); the rest is handled here, except cushion
//     comp = compressor on / off; compParams = its settings (see set() in engine/compressor.js), only the ones given
//     preGain = gain applied before the compressor and limiter (the player's loudness levelling: very loud songs are brought down first so the limiter is not working constantly; glides over about 30 ms)
//     quiet = the page is in the background (nobody watching progress): report progress only every 128 quanta even while playing
//     cushion = have the render thread buffer more (in the background and just after returning from it; passed on as its "cushion", see WATER_CUSHION in render-worker.js)
// (stretch-processor → main thread):
//   {type:"progress", outPos, srcPos, srcPosIn, heard, rate, next, jump, at, backlog, fifo, bufMs, under, primed, lim}
//     while playing with the page in the foreground: every 16 quanta (about 43 ms at 48 kHz); when paused or in the background (quiet): every 128 quanta (about 0.34 s);
//     the first one after load, seek, start or pause is sent within 16 quanta without waiting
//     outPos = seconds played since the last load / seek (output time); srcPos = the feed head (input samples); at = the sound-card clock time this message refers to (seconds)
//     srcPosIn = the input-domain playhead (at the moment being heard): tempo changes only change how fast it moves, never make it jump
//     heard = same as srcPosIn but not clamped at 0 (right after starting, what is heard is still "before the song", the engine's latency, so it is negative; the metronome needs this)
//     rate = the speed the song is moving at the moment being heard (after a tempo change it stays old until the buffered audio at the old speed has played; 0 while still filling the buffer or paused)
//     next = upcoming speed changes: [{ dt (seconds after at until heard), tempo }], empty if none. The metronome uses it to schedule beats at the right moments
//     backlog = input in flight; fifo / bufMs = rendered audio waiting to play (samples / ms); under = ms of silence padded in underruns since the last load / seek;
//     primed = enough is buffered and it is sounding; lim = the limiter's deepest gain since the previous progress (1 = none)
//   {type:"ended", jump}                        the song has played to its end
//   {type:"needPage", i, gen}                   paged source: page i is wanted (answered with "page")
//   {type:"free", buffers:[ArrayBuffer,...]}    sample data no longer needed here, transferred back so the main thread can release the memory at once (see _free)
//   {type:"dbgErr", msg}                        an exception caught here or on the render thread
// (stretch-processor ⇄ render thread, over the port): listed at the top of render-worker.js
// (out-limiter → main thread): { g, peak } every 32 quanta while there is sound (see OutLimiter)
import { Compressor } from "../engine/compressor.js?v=1";
import { LookaheadLimiter, ENGINE_LIMIT, OUT_LIMIT } from "../engine/lookahead-limiter.js?v=1";

const IN_FLIGHT_MAX = 32768;   // cap on input in flight (about 0.68 s at 48 kHz)
const FEED_CHUNK = 4096;       // feed block size
const HEARD_LAG = ENGINE_LIMIT.lookaheadMs / 1000;   // seconds between a sample leaving the render queue and being heard: the look-ahead of this processor's limiter
const LOOP_JOIN = 256;         // samples crossfaded at the loop seam (about 5 ms at 48 kHz)
const LOOP_MIN = 0.02;         // seconds: the shortest loop range (a shorter one is no loop)
const PREROLL = 0.08;          // Seconds: after a restart (load, seek), wait until this much rendered audio is buffered before sounding. Without it the first batch plays as soon as it arrives,
                               // the buffer is almost empty and an underrun is most likely right then; the silence of "not rendered yet" at the start would also count as an underrun
const SEEK_FADE = 0.004;       // Seconds: when seeking while playing, the old sound fades out and the new one fades in over this long (a hard cut is an audible tick)
// parameters forwarded to the render thread
const ENGINE_PARAMS = ["tempo", "pitchSemitones", "formantSt", "formantPreserve", "formantEnabled", "formantStrength"];

const PAGED = { paged: true };   // paged source (this.src is not an array; read with _len / _copy)
// Acknowledgements (telling the render thread "played up to here") go every 4 quanta (about 11 ms), more often than progress (every 16 quanta, 43 ms):
// the render thread only learns how much buffer was consumed, and only continues rendering, when an ack arrives, so the buffer effectively bottoms out at "water level − ack interval".
// Every 4 quanta that costs about 11 ms of the 120 ms water level used while a knob is turned (WATER_DRAGGING in render-worker.js); every 16 would cost 43 ms.
// These three are bit masks on the quantum counter: something happens in the quanta where (counter & mask) is 0, that is every mask + 1 quanta
const ACK_MASK = 3;
const PROGRESS_FAST_MASK = 15, PROGRESS_SLOW_MASK = 127;   // progress, see the protocol above

class StretchProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.opts = {
      channels: o.channels ?? 2, tempo: o.tempo ?? 1, pitchSemitones: o.pitchSemitones ?? 0,
      formantSt: o.formantSt ?? 0, formantPreserve: !!o.formantPreserve, formantEnabled: o.formantEnabled !== false,
      formantStrength: o.formantStrength != null ? o.formantStrength : 1, comp: o.comp === true,
    };
    this.comp = new Compressor(sampleRate);
    this.lim = new LookaheadLimiter(sampleRate, ENGINE_LIMIT);
    this._fadeLen = Math.max(1, Math.round(SEEK_FADE * sampleRate));
    this._preroll = Math.round(PREROLL * sampleRate);
    this._primed = false; this._fadeIn = 0;      // whether enough is buffered; samples left in the fade-in
    this._seekTo = null; this._fadeOut = 0;       // where to jump once the old sound has faded out; samples left in the fade-out
    this.comp.enabled = this.opts.comp;
    if (o.compParams) this.comp.set(o.compParams);
    this._pg = this._pgTarget = o.preGain > 0 ? o.preGain : 1;
    this._pgK = 1 - Math.exp(-1 / (0.03 * sampleRate));
    this.src = null;
    this.srcPos = 0;
    // Loop range { a, b } (samples): when feeding reaches b it continues from a (no engine reset, the sound is continuous; see _feedWorker).
    // _wrapped = total amount wrapped back in this round; _wraps = wraps already fed but not yet heard (at = where the continuous feed count was when it wrapped, shift = how far it went back)
    this.loop = null; this._wrapped = 0; this._wraps = [];
    this.playing = false;
    this.ended = false;
    this.outSamples = 0;
    this.frameCount = 0;
    // render-thread side state
    this._wport = null;
    this.rq = [];          // rendered batches waiting to play (each batch is channels × Float32Array)
    this.rqOff = 0;        // samples of the head batch already played
    this._inflight = 0;    // fed − consumed (input samples)
    this._wDrained = false;
    this._wInputDoneSent = false;
    // what multiplier the output was rendered at: [{ at (from which output sample, same count as _wPlayed), tempo, pitch }]; the render thread reports the boundary ("rate") when the multiplier changes.
    // After a tempo change, the few tenths of a second already rendered in the buffer and engine are still at the old speed: progress maps each segment back to the input domain at its own speed, so the heard position never goes backwards or jumps
    this._wGen = 0;                                 // round number (incremented on every reset): late "rate" messages from the previous round do not count
    this._rates = [{ at: 0, tempo: this.opts.tempo || 1, pitch: this.opts.pitchSemitones || 0 }];
    this.port.onmessage = (e) => {
      try { this._onMsg(e.data); }
      catch (err) { this.port.postMessage({ type: "dbgErr", msg: String((err && err.stack) || err) }); }
    };
  }

  /**
   * Data of the song no longer needed: hand it back to the main thread so it can free the memory immediately ({type:"free"}; on the main thread see releaseBuffers in player/core.js).
   * Dropping the reference here is not enough: the playback thread rarely allocates, garbage collection comes very late, and the old song's tens to hundreds of MB would stay allocated
   */
  _free(src) {
    if (!src || src === PAGED || !Array.isArray(src)) return;
    try { const bufs = [...new Set(src.map((c) => c && c.buffer))].filter((b) => b && b.byteLength > 0); if (bufs.length) this.port.postMessage({ type: "free", buffers: bufs }, bufs); } catch (_) { /* if it cannot be transferred, leave it to garbage collection */ }
  }
  /** the pages of a paged source held here, handed back like the rest */
  _freePages() {
    if (!this.paged) return;
    for (const page of this.paged.pages.values()) this._free(page);
    this.paged.pages.clear();
  }
  /** seek / song change: clear the queues and have the render thread start its engine afresh */
  _restart() {
    this.rq = []; this.rqOff = 0; this._inflight = 0;
    this._wDrained = false; this._wInputDoneSent = false;
    this._wPlayed = 0; this._wPosted = 0; this._wHeld = 0;
    this._underSamples = 0; this._underMs = 0;   // underrun statistics reset as well
    this._primed = false;                         // buffer up again (see PREROLL)
    this._kick = true;                            // position changed: send the next progress without waiting
    this._wGen++;
    this._wrapped = 0; this._wraps.length = 0;    // loop: not wrapped yet in this round (see _feedWorker)
    this._rates = [{ at: 0, tempo: this.opts.tempo || 1, pitch: this.opts.pitchSemitones || 0 }];
    if (this._wport) this._wport.postMessage({ type: "reset", gen: this._wGen });
  }
  /** the position in the song (samples) of what is being heard right now */
  _heardIn() {
    // Input-domain playhead = fed − in flight − rendered but not yet played (mapped back to the input domain).
    // Without subtracting the last term, the part pre-rendered by the render thread would put the progress bar ahead of the sound.
    // The engine's own latency must also be subtracted, or the playhead runs about a quarter second ahead of what is heard (the metronome and progress bar would not line up).
    // Input that has entered the engine but not been heard = the output from "what is heard now" to "the engine's synthesis head" (sent but not played + rendered in the engine but not read
    //   + half the synthesis window and the resampler's 2 samples (scaled by the pitch ratio), and back through the output limiter's look-ahead), mapped back to the input domain + half the analysis window.
    // When mapping back, each segment uses the speed it was rendered at (_rates): mapping everything at the "currently requested" speed would make the heard position jump back a few tenths of a second on a tempo change.
    const played = this._wPlayed || 0, heard = played - HEARD_LAG * sampleRate, R = this._rates;
    while (R.length > 1 && R[1].at <= heard) R.shift();          // boundaries already heard are dropped (keeping the start of the last segment)
    let lead;
    if (this._wFrame) {
      const pitch = Math.pow(2, (R[R.length - 1].pitch || 0) / 12);
      lead = this._inSpan(heard, Math.max(played, this._wPosted || 0) + (this._wHeld || 0) + (this._wFrame / 2 + 2) / pitch) + this._wFrame / 2;
    } else lead = this._inSpan(played, Math.max(played, this._wPosted || 0));
    // the loop has wrapped: first work out what is heard from the continuous feed count, then subtract the wraps already heard
    const lin = this.srcPos + this._wrapped - this._inflight - lead, W = this._wraps;
    while (W.length && W[0].at <= lin) W.shift();
    let ahead = 0;
    for (let i = 0; i < W.length; i++) ahead += W[i].shift;
    return lin - (this._wrapped - ahead);
  }
  _doSeek(pos) {
    this.srcPos = Math.max(0, Math.min(pos | 0, this._len()));
    this.ended = false;
    this.outSamples = 0;
    this._restart();
  }
  /** fading out before a jump: this block ramps down over the remaining fade length, and when it reaches 0 the jump happens (the rest of this block is silent) */
  _seekFade(out) {
    const n = out[0].length;
    for (let i = 0; i < n; i++) {
      const g = this._fadeOut > 0 ? this._fadeOut-- / this._fadeLen : 0;
      for (let c = 0; c < out.length; c++) out[c][i] *= g;
    }
    if (this._fadeOut <= 0) { const pos = this._seekTo; this._seekTo = null; this._doSeek(pos); }
  }

  _onMsg(d) {
    if (!d || !d.type) return;
    if (d.jump != null) this._jump = d.jump;
    switch (d.type) {
      case "workerPort": {
        const replaced = !!this._wport;
        this._wport = d.port;
        this._wport.onmessage = (e) => this._onWorkerMsg(e.data);
        // The render thread was replaced while a song is under way (the main thread rebuilds it after a crash). Whatever was handed to the old one is gone and will never be
        // reported as consumed, and the new one counts its output from zero: start a new round at the position being heard, exactly as a seek there does
        if (replaced && this.src && !this.ended && (this.srcPos > 0 || this._inflight > 0)) this._doSeek(Math.max(0, this._heardIn()));
        else this._wport.postMessage({ type: "gen", gen: this._wGen });
        break;
      }
      case "extend":
        if (this.src && this.src !== PAGED && d.channels && d.channels[0].length >= this.src[0].length) { this._free(this.src); this.src = d.channels; this.srcScale = d.scale || 1; this.partial = false;
          if (this.loop) { this.loop.b = Math.min(this.loop.b, this._len()); if (this.loop.b - this.loop.a < LOOP_MIN * sampleRate) this.loop = null; }      // only now can the loop's out point be clamped to the full song length
        }
        break;
      case "final":
        if (this.partial && this.src && this.src !== PAGED) { this.partial = false;
          if (this.loop) { this.loop.b = Math.min(this.loop.b, this._len()); if (this.loop.b - this.loop.a < LOOP_MIN * sampleRate) this.loop = null; }
        }
        break;
      case "loadPaged":
        this._seekTo = null; this.loop = null;
        this.partial = false;
        this._free(this.src); this._freePages();
        this.paged = { length: d.length, size: d.size, gen: d.gen, pages: new Map(), asked: new Set() };
        this.srcCh = d.nch === 4 ? 4 : 0;       // a 4-channel source: [rest L, rest R, vocals L, vocals R]; the render thread gives the vocals their own engine (only it gets the formant)
        this.src = PAGED;
        this.srcPos = 0; this.ended = false; this.playing = false; this.outSamples = 0;
        this._restart();
        this._ask(0); this._ask(1);
        break;
      case "page":
        if (this.paged && d.gen === this.paged.gen) { this.paged.pages.set(d.i, d.channels); this.paged.asked.delete(d.i); }
        else this._free(d.channels);                // a page of a song that is no longer the one loaded
        break;
      case "load":
        this._seekTo = null; this.loop = null;
        this._freePages(); this.paged = null;
        this.partial = !!d.partial;
        this._free(this.src);
        this.src = d.channels;
        this.srcCh = d.channels && d.channels.length >= 4 ? 4 : 0;
        this.srcScale = d.scale || 1;
        this.srcPos = 0;
        this.ended = false;
        this.playing = false;
        this.outSamples = 0;
        this._restart();
        break;
      case "unload":
        // about to change songs while the new one is still decoding: drop this song's data first (a 7-minute song takes over 80 MB; otherwise both songs are in memory during the seconds the new one decodes)
        this._seekTo = null; this._freePages(); this.paged = null; this.partial = false; this.loop = null;
        this._free(this.src);
        this.src = null; this.srcPos = 0; this.ended = false; this.playing = false; this.outSamples = 0;
        this._restart();
        break;
      case "play":
        this.playing = true; this._kick = true;
        break;
      case "pause":
        this.playing = false; this._kick = true;
        if (this._seekTo != null) { const pos = this._seekTo; this._seekTo = null; this._doSeek(pos); }
        break;
      case "seek": {
        // currently sounding: fade the old sound out first (a few ms) and jump when done; after the jump, buffer up and fade in (see _drainWorker)
        if (this.playing && this._primed && this.rq.length) { if (this._seekTo == null) this._fadeOut = this._fadeLen; this._seekTo = d.pos; break; }
        this._seekTo = null;
        this._doSeek(d.pos);
        break;
      }
      case "loop": {
        // Loop range (samples); a or b missing = cancel. The range is at least LOOP_MIN long.
        // If the feed head has just passed b when it is set ("this is the out point": the heard position is at b, the feed is a few tenths of a second ahead): jump back to a right away (fading out a few ms first, like a seek)
        // Only the start is loaded (partial): the out point may be in a part not decoded yet. Keep it as given (clamping to "the current length" would wrap at the end of the short start,
        // or drop the whole loop as invalid so it would not loop even after the whole song arrives); clamp when the whole song arrives (extend); while the out point is not available yet, do not wrap (see _feedWorker)
        const len = this.partial ? Infinity : this._len(), a = Math.max(0, Math.round(d.a)), b = Math.min(len, Math.round(d.b));
        this.loop = Number.isFinite(a) && Number.isFinite(b) && b - a >= LOOP_MIN * sampleRate ? { a, b } : null;
        const L = this.loop;
        if (L && this.srcPos >= L.b && this.srcPos - L.b <= 2 * sampleRate && this._seekTo == null) {
          if (this.playing && this._primed && this.rq.length) { this._fadeOut = this._fadeLen; this._seekTo = L.a; }
          else this._doSeek(L.a);
        }
        this._kick = true;
        break;
      }
      case "params": {
        const forward = {};
        let any = false;
        for (const key of ENGINE_PARAMS) if (d[key] != null) { this.opts[key] = forward[key] = d[key]; any = true; }
        if (any && this._wport) this._wport.postMessage({ type: "params", ...forward });
        if (d.comp != null) {
          this.opts.comp = !!d.comp;
          this.comp.enabled = this.opts.comp;
          if (!this.opts.comp) this.comp.reset();
        }
        if (d.compParams) this.comp.set(d.compParams);      // compressor threshold, ratio… (only the ones given)
        if (d.preGain > 0) this._pgTarget = d.preGain;
        if (d.quiet != null) { this._quiet = !!d.quiet; this._kick = true; }
        // cushion: have the render thread buffer more (used in the background and right after returning to the foreground; see WATER_CUSHION in render-worker.js)
        if (d.cushion != null && this._wport) this._wport.postMessage({ type: "cushion", on: !!d.cushion });
        break;
      }
    }
  }

  _onWorkerMsg(d) {
    if (!d || !d.type) return;
    if (d.type === "dbgErr") { try { this.port.postMessage({ type: "dbgErr", msg: d.msg }); } catch (_) {} return; }
    if (d.type === "rate") {
      if ((d.gen || 0) !== this._wGen) return;                   // from the previous round (sent before the seek, arriving only now)
      const R = this._rates;
      while (R.length > 1 && R[R.length - 1].at >= d.at) R.pop();   // changed again before its turn came: that part was never rendered
      R.push({ at: d.at, tempo: d.tempo || 1, pitch: d.pitchSemitones || 0 });
      this._kick = true;                                          // the metronome needs to know early
      return;
    }
    if (d.type === "out") {
      if ((d.gen || 0) !== this._wGen) return;                    // from the previous round (sent before the seek / song change, arriving only now): discard both the audio and the accounting (see render-worker.js)
      if (d.consumed) this._inflight -= d.consumed;
      if (d.posted != null) this._wPosted = d.posted;
      if (d.held != null) this._wHeld = d.held;
      if (d.frame) this._wFrame = d.frame;
      if (d.drained) { this._wDrained = true; return; }
      if (d.ch && d.ch.length) this.rq.push(d.ch);
    }
  }

  _feedWorker() {
    // file playback: feed in blocks while input in flight is below the cap (copy, then transfer)
    const srcLen = this._len();
    let guard = 4;
    while (this.playing && !this.ended && this.srcPos < srcLen &&
           this._inflight < IN_FLIGHT_MAX && guard-- > 0) {
      // loop: before the out point, feed only up to the out point; at the out point continue from the in point (the engine does not know it wrapped and keeps going, so the sound is continuous)
      const L = this.loop && this.srcPos < this.loop.b && this.loop.b <= srcLen ? this.loop : null;
      let len = Math.min(FEED_CHUNK, (L ? L.b : srcLen) - this.srcPos);
      if (this.paged) len = Math.min(len, this._ready(this.srcPos) - this.srcPos);   // paged source: only feed pages that have arrived (if the next page is still on its way, feed to the end of this one)
      const chunks = len > 0 ? this._copy(this.srcPos, this.srcPos + len) : null;
      if (!chunks) break;                                  // paged source: this page has not arrived; wait for the main thread to send it (the buffer drains meanwhile, feeding resumes when it arrives)
      const wrap = L && this.srcPos + len === L.b;
      if (wrap) this._loopJoin(chunks, L);
      this._wport.postMessage({ type: "in", chunks }, chunks.map((c) => c.buffer));
      this.srcPos += len;
      this._inflight += len;
      if (wrap) {
        this._wraps.push({ at: this.srcPos + this._wrapped, shift: L.b - L.a });
        this._wrapped += L.b - L.a;
        this.srcPos = L.a;
      }
    }
    if (!this._wInputDoneSent && this.srcPos >= srcLen && !this.partial) {
      this._wInputDoneSent = true;
      this._wport.postMessage({ type: "inputDone" });
    }
  }

  /**
   * Loop seam: over the last few ms before the out point, crossfade from "the audio before the out point" to "the audio before the in point", so the waveform is continuous at the in point (a hard join ticks).
   * no crossfade if the bit before the in point is unavailable (the in point is at the very start of the song, or that page of a paged source is missing)
   */
  _loopJoin(chunks, L) {
    const n = Math.min(LOOP_JOIN, chunks[0].length, L.a);
    if (n < 8) return;
    const pre = this._copy(L.a - n, L.a);
    if (!pre) return;
    for (let c = 0; c < chunks.length; c++) {
      const x = chunks[c], p = pre[Math.min(c, pre.length - 1)], off = x.length - n;
      for (let i = 0; i < n; i++) { const w = (i + 1) / n; x[off + i] = x[off + i] * (1 - w) + p[i] * w; }
    }
  }

  /** total samples in the source */
  _len() { return this.paged ? this.paged.length : this.src && this.src !== PAGED ? this.src[0].length : 0; }
  /** copy channels [from, to) of the source; for a paged source with a missing page, request it and return null */
  _copy(from, to) {
    const nch = this.srcCh || this.opts.channels;      // 4 = a source with the vocal stem (see "load" / "loadPaged")
    if (!this.paged) {
      const out = [];
      for (let c = 0; c < nch; c++) {
        const ch = this.src[Math.min(c, this.src.length - 1)];
        if (ch instanceof Float32Array) { out.push(ch.slice(from, to)); continue; }
        const o = new Float32Array(to - from), k = this.srcScale;          // 16-bit: scale back to the original level
        for (let i = 0; i < o.length; i++) o[i] = ch[from + i] * k;
        out.push(o);
      }
      return out;
    }
    const P = this.paged, size = P.size, first = Math.floor(from / size), last = Math.floor((to - 1) / size);
    // request two more pages ahead (enough for 20-odd seconds) and drop distant pages (after a long seek, the earlier ones are not needed)
    for (let i = first; i <= last + 2; i++) this._ask(i);
    // While a loop is on, the pages around its in point are asked for ahead of time and kept: at the out point the seam needs the samples just before the in point,
    // and feeding goes on from the in point at once (a page dropped on the way to the out point would mean a hard join and a wait)
    const L = this.loop, keepLo = L ? Math.floor(Math.max(0, L.a - LOOP_JOIN) / size) : 1, keepHi = L ? Math.floor((L.a + FEED_CHUNK) / size) : 0;
    for (let i = keepLo; i <= keepHi; i++) this._ask(i);
    for (const i of P.pages.keys()) if ((i < first - 1 || i > last + 3) && (i < keepLo || i > keepHi)) { this._free(P.pages.get(i)); P.pages.delete(i); }
    for (let i = first; i <= last; i++) if (!P.pages.has(i)) return null;
    const out = [];
    for (let c = 0; c < nch; c++) {
      const o = new Float32Array(to - from);
      for (let i = first; i <= last; i++) {
        const pg = P.pages.get(i), ch = pg[Math.min(c, pg.length - 1)], s = i * size, a = Math.max(from, s), b = Math.min(to, s + ch.length);
        if (b > a) o.set(ch.subarray(a - s, b - s), a - from);
      }
      out.push(o);
    }
    return out;
  }
  /** paged source: how far the pages from pos onwards are continuously available (samples); pos itself if its page has not arrived */
  _ready(pos) {
    const P = this.paged; let i = Math.floor(pos / P.size);
    for (let k = i; k <= i + 2; k++) this._ask(k);
    while (P.pages.has(i)) i++;
    return Math.min(P.length, i * P.size);
  }
  _ask(i) {
    const P = this.paged;
    if (!P || i < 0 || i * P.size >= P.length || P.pages.has(i) || P.asked.has(i)) return;
    P.asked.add(i);
    this.port.postMessage({ type: "needPage", i, gen: P.gen });
  }

  _drainWorker(out) {
    const n = out[0].length, nch = out.length;
    if (!this._primed) {
      // Just restarted: output silence until PREROLL worth is rendered (not counted as underrun), then start playing (or once the whole song is rendered), fading in over the first few ms
      // the render thread stops at its water level (120 ms while a knob is being turned, more otherwise; see render-worker.js), so PREROLL is normally reached; if the buffer has not grown for a while, stop waiting anyway
      const queued = this.rq.reduce((sum, b) => sum + b[0].length, 0) - this.rqOff;
      this._stall = queued > 0 && queued === this._lastQueued ? (this._stall || 0) + 1 : 0; this._lastQueued = queued;
      if (queued < this._preroll && !this._wDrained && this._stall < 8) { for (let c = 0; c < nch; c++) out[c].fill(0); return 0; }
      this._primed = true; this._fadeIn = this._fadeLen; this._stall = 0; this._lastQueued = -1;
    }
    let filled = 0;
    while (filled < n && this.rq.length) {
      const head = this.rq[0];
      const avail = head[0].length - this.rqOff;
      const take = Math.min(n - filled, avail);
      for (let c = 0; c < nch; c++) out[c].set(head[c].subarray(this.rqOff, this.rqOff + take), filled);
      filled += take;
      this.rqOff += take;
      if (this.rqOff >= head[0].length) { this.rq.shift(); this.rqOff = 0; }
    }
    if (this._fadeIn > 0) {
      for (let i = 0; i < filled && this._fadeIn > 0; i++, this._fadeIn--) {
        const g = 1 - this._fadeIn / this._fadeLen;
        for (let c = 0; c < nch; c++) out[c][i] *= g;
      }
    }
    if (filled < n) {
      for (let c = 0; c < nch; c++) out[c].fill(0, filled);
      // The song's own end (all of it fed, the render thread drained) leaves its last quantum part empty; anything else is an underrun
      if (!(this._wDrained && this._wInputDoneSent)) {
        // Underrun: the render thread fell behind, so silence is padded here (heard as dropouts). Accumulated and reported; the UI shows "underrun x ms"
        this._underSamples = (this._underSamples || 0) + (n - filled);
        // tell the render thread "it was just starved": buffer more for the next few seconds (said at most once per second)
        if (this._wport && currentTime - (this._starvedAt || -9) > 1) { this._starvedAt = currentTime; this._wport.postMessage({ type: "starved" }); }
        this._underMs = Math.round((this._underSamples / sampleRate) * 1000);
      }
    }
    this._wPlayed = (this._wPlayed || 0) + filled;   // cumulative played samples: reported to the render thread (water level) and used to correct progress
    return filled;
  }

  /** how many input samples the output range [a, b) (same count as _wPlayed) maps back to: each segment at the speed it was rendered at */
  _inSpan(a, b) {
    const R = this._rates;
    let sum = 0;
    for (let i = 0; i < R.length; i++) {
      const lo = i === 0 ? a : Math.max(a, R[i].at), hi = i + 1 < R.length ? Math.min(b, R[i + 1].at) : b;
      if (hi > lo) sum += (hi - lo) * R[i].tempo;
    }
    return sum;
  }

  process(_inputs, outputs) {
    // No exception may escape here: once a processor throws, the node is stopped for good, which looks like "the sound suddenly died, the page must be reloaded".
    // So on error output silence, report at a limited rate, and carry on with the next quantum.
    try { return this._processUnguarded(outputs); }
    catch (err) {
      this._errCount = (this._errCount || 0) + 1;
      if (this._errCount <= 3 || this._errCount % 200 === 0) {
        try {
          this.port.postMessage({ type: "dbgErr", msg: `#${this._errCount} ${String((err && err.stack) || err)}` });
        } catch (_) {}
      }
      for (const o of outputs[0]) o.fill(0);
      return true;
    }
  }

  _processUnguarded(outputs) {
    const out = outputs[0];
    if (!this._wport) {                       // render thread not connected yet: silence
      for (let c = 0; c < out.length; c++) out[c].fill(0);
    } else {
      if (this.src && this.playing) this._feedWorker();
      // nothing is taken while paused (the queue stays, so resuming joins seamlessly)
      if (this.playing) { this.outSamples += this._drainWorker(out); if (this._seekTo != null) this._seekFade(out); }
      else for (let c = 0; c < out.length; c++) out[c].fill(0);
      // finished: all input fed, render thread drained, queue played
      if (this.playing && !this.ended && this.src && this._wInputDoneSent &&
          this._wDrained && this.rq.length === 0 && this.rqOff === 0) {
        this.ended = true;
        this.playing = false;
        this.port.postMessage({ type: "ended", jump: this._jump });
      }
    }

    const q = this.frameCount++;
    // Acknowledgements (the render thread advances its water level on them): every 4 quanta (ACK_MASK) while playing; when paused with nothing played, none are sent (it would only wake the render thread for nothing)
    if ((q & ACK_MASK) === 0 && this._wport && (this.playing || this._wPlayed !== this._ackSent)) {
      this._ackSent = this._wPlayed;
      this._wport.postMessage({ type: "ack", played: this._wPlayed || 0 });
    }
    // progress: report slowly when paused or in the background (nobody watching); report fast as usual right after the position changed (_kick)
    const slow = (!this.playing || this._quiet) && !this._kick;
    if ((q & (slow ? PROGRESS_SLOW_MASK : PROGRESS_FAST_MASK)) === 0) {
      this._kick = false;
      const heardIn = this._heardIn(), srcPosIn = Math.max(0, heardIn), R = this._rates, heard = (this._wPlayed || 0) - HEARD_LAG * sampleRate;
      let rate = this.playing && this._primed ? R[0].tempo : 0, pos = srcPosIn, heardPos = heardIn;
      const next = [];
      for (let i = 1; i < R.length; i++) next.push({ dt: (R[i].at - heard) / sampleRate, tempo: R[i].tempo });
      if (this._seekTo != null) { pos = heardPos = this._seekTo; rate = 0; next.length = 0; }    // fading out before a jump: report the target position and do not move yet
      const queued = this.rq.reduce((sum, b) => sum + b[0].length, 0) - this.rqOff;
      this.port.postMessage({
        type: "progress",
        outPos: this.outSamples / sampleRate,       // seconds (output domain)
        srcPos: this.srcPos, srcPosIn: pos, heard: heardPos, rate, next, jump: this._jump,
        at: currentTime,                            // which sound-card clock time this position belongs to (messages reach the main thread a few to a few tens of ms late; beat alignment needs this)
        backlog: this._inflight,
        fifo: queued, bufMs: (queued / sampleRate) * 1000,   // output waiting to play
        under: this._underMs || 0,
        primed: this._primed,                       // buffered enough and started sounding (the debug "lowest it has been" only counts from here)
        lim: this.lim.takeMinGain(),                // the deepest gain reduction of the limiter since the previous report (gain, 1 = none; for debug info)
      });
    }
    // Output: pre-gain (loudness levelling) → compressor (switchable) → look-ahead limiter (ENGINE_LIMIT: peaks stay at or under its threshold, no clipping harmonics); the last two are the same code as offline export.
    // The pre-gain sits before the limiter: after tempo / pitch changes, loud masters peak about 5 dB higher than before (the phase vocoder spreads transients and phases do not line up),
    // so bringing the level down first leaves the limiter only the occasional peak; pulling it down after limiting would mean loud songs are limited by 1–7 dB all the time
    if (out.length && (this._pg !== 1 || this._pgTarget !== 1)) {
      const k = this._pgK, t = this._pgTarget; let g = this._pg;
      if (Math.abs(t - g) < 1e-5) { g = t; for (const o of out) for (let i = 0; i < o.length; i++) o[i] *= g; }
      else for (let i = 0; i < out[0].length; i++) { g += (t - g) * k; for (const o of out) o[i] *= g; }
      this._pg = g;
    }
    if (this.comp.enabled && out.length) this.comp.process(out);
    if (out.length) this.lim.process(out);
    return true;
  }
}

registerProcessor("stretch-processor", StretchProcessor);

// The final stage (player.js connects it after the equalizer, balance and metronome): a look-ahead limiter, peaks no higher than its threshold.
// The stretch-processor output was already limited, but boosting the EQ afterwards and adding the metronome's clicks can still go over 1;
// a per-sample soft limiter is not used here (its knee is narrow, so the excess is effectively clipped, which sounds like distortion). Its settings are OUT_LIMIT (engine/lookahead-limiter.js).
// report every 32 quanta: the deepest gain reduction in that time and the incoming peak (for debug info); nothing is reported when it was all silence
class OutLimiter extends AudioWorkletProcessor {
  constructor() { super(); this.lim = new LookaheadLimiter(sampleRate, OUT_LIMIT); this.peak = 0; this.k = 0; }
  process(inputs, outputs) {
    const inp = inputs[0], out = outputs[0];
    if (!inp || !inp.length) { for (const o of out) o.fill(0); return true; }
    let pk = this.peak;
    for (let c = 0; c < out.length; c++) {
      const src = inp[c] || inp[0], o = out[c];
      o.set(src);
      for (let i = 0; i < o.length; i++) { const a = o[i] < 0 ? -o[i] : o[i]; if (a > pk) pk = a; }
    }
    this.peak = pk;
    this.lim.process(out);
    // no report when there is no sound (paused, not started): it would only wake the main thread for nothing
    if ((++this.k & 31) === 0) { const g = this.lim.takeMinGain(); if (this.peak > 0 || g < 1) this.port.postMessage({ g, peak: this.peak }); this.peak = 0; }
    return true;
  }
}
registerProcessor("out-limiter", OutLimiter);
