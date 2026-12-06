// metronome.js — metronome: clicks along the beats of the song being played (the first beat of a bar is a little higher).
//
// Where the beats are: the BPM and first-beat position measured during analysis (bpm / anchor / barOffset in the library), plus this song's manual offset.
// Tracks whose tempo drifts (live recordings and the like) use the beat-by-beat table found during analysis (grid.beats) instead of the straight grid; see beatsBetween in core.js.
// These are positions on "the song's own timeline"; once the song's tempo is changed, they convert to the sound-card clock: card time = now + (beat position − current position) / multiplier.
// Every 40 ms it schedules the beats of the next 0.2 s on the sound-card clock (Web Audio timing is sample-accurate and unaffected by page stalls).
// When the browser throttles timers (background, lock screen) it schedules more automatically, up to 3 s.
// "The current position" comes from the player's position reports every 40-odd ms (the position at the moment being heard: the playback thread has already subtracted the engine's inherent latency and buffering,
// and attaches a sound-card clock timestamp): extrapolated between reports; when a report differs only slightly from the extrapolation, only part of the difference is corrected.
// Extrapolation uses the playback thread's "multiplier at the moment being heard" and "when the multiplier changes next" (timing, see progress in stretch-worklet.js),
// not "the multiplier just dialled in": after turning the tempo, the old speed is still heard from the buffer for a few tenths of a second. Extrapolating with the new multiplier at once would differ too much from the reports,
// get treated as "a jump" and realigned, so turning the tempo would fire several clicks in a row or pause for a beat or two. Before sounding (buffering) or while paused the multiplier is 0: nothing is scheduled.
// Every scheduled click is remembered: on a seek, song change, pause, offset change, grid change, or a change in the multiplier timeline, those not yet sounded are cancelled and rescheduled (left in place they would click again,
// double up with the new ones, and since more are scheduled in the background, keep clicking for seconds after a pause).
//
// The clicks go to the player's clickBus: they skip the EQ, do not show in the waveform, and are not in exports.
//
// Waiting for the first mark: the scrolling waveform draws a dot on every beat. At the moment clicking would start (metronome on, playback start, seek, song change) it stays silent
// until the waveform's first dot has actually been drawn (release), then clicks from the next beat; otherwise a click "without a dot" is heard first and does not match the picture.
// Only waits when the scrolling waveform is visible (waitMark() is true); in the flow style or with the page in the background it clicks from the first beat as usual.
import { beatsBetween, LOOP_MIN } from "../core.js";

const AHEAD = 0.2, EVERY = 40;            // how many seconds to schedule ahead; how often to check (ms)
const JUMP = 0.06;                        // seconds: a reported position this far from the extrapolated one is a jump (seek, song change), anything nearer is drift to smooth out

export class Metronome {
  constructor(player) {
    this.player = player;
    this.on = false; this.vol = 0.6;
    this.grid = null;                     // { bpm, anchor, beatsPerBar, barOffset, beats?, mapBpm? } (see beatsBetween in core.js)
    this.offset = 0;                      // this song's offset (seconds)
    this.tempo = 1;                       // the multiplier currently requested (only used for extrapolation until the playback thread has reported one)
    this.ref = null;                      // { pos, t, rate, next }: at sound-card time t the song is at pos, moving at rate; next = [{ t, rate }] multiplier changes after that
    this.pending = [];                    // scheduled clicks { when (sound-card clock), time (seconds into the song), g (its gain node) }
    this.until = -1;                      // how far along the song's timeline has been scheduled
    this.timer = 0; this.lastTick = 0;
    this.held = true;                     // waiting for the first mark (see the top of the file)
    this.waitMark = null;                 // () => whether to wait (supplied by the UI: only when the scrolling waveform is visible)
    this.loop = null;                     // loop range { a, b } (seconds): after b, the song continues from a (see setLoop)
  }
  /**
   * Loop range (seconds; no arguments = cancel). The playback thread continues from a after b, and the reported position goes back with it;
   * this side knows in advance, so beats around the wrap are scheduled as usual (those after b as "continuing from a"), and it is not treated as a seek that stops and realigns
   */
  setLoop(a = null, b = null) {
    const L = Number.isFinite(a) && Number.isFinite(b) && b - a >= LOOP_MIN ? { a, b } : null;
    if ((!L && !this.loop) || (L && this.loop && L.a === this.loop.a && L.b === this.loop.b)) return;
    this.loop = L; this._restart();
  }
  setOn(on) { if (on && !this.on) this.held = true; this.on = !!on; this._run(); }
  /** a dot was drawn on the scrolling waveform: if waiting, click from the next beat */
  release() { if (this.held) { this.held = false; this.until = -1; } }
  /** a new set of beats (song change, sync multiplier change, the user resetting the first beat). Does nothing if it is the same as now */
  setGrid(grid, offset = 0) {
    const same = (a, b) => (!a && !b) || (a && b && a.bpm === b.bpm && a.anchor === b.anchor && a.beatsPerBar === b.beatsPerBar && a.barOffset === b.barOffset && a.beats === b.beats && a.mapBpm === b.mapBpm);
    if (same(grid, this.grid) && offset === this.offset) return;
    this.grid = grid; this.offset = offset; this._restart();
  }
  setOffset(sec) { if (sec === this.offset) return; this.offset = sec; this._restart(); }
  /** the requested multiplier changed (turning the tempo, sync). Only noted: when the new speed is really heard is decided by the timeline reported by the playback thread (see the top of the file) */
  setTempo(tempo) {
    if (tempo === this.tempo) return;
    const ctx = this.player.ctx;
    if (ctx && this.ref && !this.ref.reported) { const now = ctx.currentTime; this.ref = { pos: this._posAt(now), t: now, rate: tempo, next: [] }; }
    this.tempo = tempo;
  }
  /** where the song is now (seconds, extrapolated from the last report); null if unknown */
  position() {
    const ctx = this.player.ctx;
    if (!ctx || !this.ref) return null;
    return this.player.playing ? this._posAt(ctx.currentTime) : this.ref.pos;
  }
  /**
   * The position jumped (song change, seek, pause and resume): realign from the next position report. floor = the jump target (seconds): beats before it are not clicked;
   * in the moment after the jump starts sounding, the "heard position" is a few tens of ms before the target (half of the engine's starting window is empty), and beats there have no sound
   */
  resync(floor = null) { this.ref = null; this.held = true; this._restart(); this.floor = Number.isFinite(floor) ? floor : null; }
  /**
   * The player reports a position (seconds); at = the sound-card clock of this position (timestamped by the playback thread; otherwise the time the message arrived, a few to a dozen ms late);
   * timing = { rate, next: [{ dt, tempo }], pos }: the multiplier at the moment being heard, a change to tempo dt seconds later, and the position not clamped at 0 (see stretch-worklet.js)
   */
  progress(pos, at, timing = null) {
    const ctx = this.player.ctx;
    if (!ctx) return;
    if (timing && Number.isFinite(timing.pos)) pos = timing.pos;          // negative right after playback starts (the song's second 0 has not come yet): extrapolate faithfully so the first beats are not early
    const t = Number.isFinite(at) ? at : ctx.currentTime;
    const reported = !!timing && Number.isFinite(timing.rate);
    const rate = reported ? timing.rate : this.player.playing ? this.tempo : 0;
    const next = reported && Array.isArray(timing.next) ? timing.next.filter((x) => x && x.dt > 0 && x.tempo > 0).map((x) => ({ t: t + x.dt, rate: x.tempo })) : [];
    if (this.ref && this.ref.rate > 0) {                                     // it was not moving at the previous report (buffering, paused): take this one as is, no smoothing
      let guess = this._posAt(t);
      // loop: straight extrapolation is already near b but the report is near a = it has wrapped. Shift the whole timeline back by one range length (scheduled clicks and the schedule position go back too)
      const L = this.loop;
      if (L && guess > L.b - JUMP && Math.abs(pos - (guess - (L.b - L.a))) < Math.abs(pos - guess)) {
        const len = L.b - L.a;
        guess -= len; this.until -= len;
        for (const c of this.pending) if (c.time >= L.b - 1e-6) c.time -= len;
        this.ref = { ...this.ref, pos: this.ref.pos - len };
      }
      const err = pos - guess;
      if (Math.abs(err) < JUMP) pos = guess + err * 0.1; else { this.held = true; this._restart(); }      // a small difference: correct only 10% each time (more makes the beats jitter); a large one = a real jump (song change, seek): wait for the first mark again
    }
    const fresh = !this.ref;
    this.ref = { pos, t, rate, next, reported };
    if (fresh) { this.until = Math.max(this.until, this.floor ?? pos); this.floor = null; }       // just jumped here: beats before the jump target are not clicked (see resync)
    if (this._resettle() && this.timer && !this.held) this._schedule();        // reschedule the cancelled ones right away: waiting for the next timer tick (40 ms) would miss the one about to sound
    this._run();
  }
  /** where the song is at sound-card time T (extrapolated segment by segment along ref's timeline) */
  _posAt(T) {
    const r = this.ref;
    let pos = r.pos, cur = r.t, rate = r.rate;
    for (const n of r.next) { if (n.t >= T) break; if (n.t > cur) { pos += (n.t - cur) * rate; cur = n.t; } rate = n.rate; }
    return pos + (T - cur) * rate;
  }
  /** the reverse: when (sound-card clock) second p of the song is heard; Infinity if the current timeline never gets there */
  _timeOf(p) {
    const r = this.ref;
    let pos = r.pos, cur = r.t, rate = r.rate;
    for (const n of r.next) {
      if (n.t > cur) { const reach = pos + (n.t - cur) * rate; if (reach >= p && rate > 0) return cur + (p - pos) / rate; pos = reach; cur = n.t; }
      rate = n.rate;
    }
    return rate > 0 ? cur + (p - pos) / rate : Infinity;
  }
  /** cancel the clicks not yet sounded and reschedule from now */
  _restart() {
    const now = this.player.ctx ? this.player.ctx.currentTime : 0;
    for (const c of this.pending) if (c.when > now + 0.002) try { c.g.disconnect(); } catch { /* already disconnected */ }
    this.pending = this.pending.filter((c) => c.when <= now + 0.002);
    this.until = -1;
  }
  /** The timeline was updated (new position report, multiplier): cancel scheduled clicks that would move by 2 ms or more on the new timeline (returns whether any were cancelled) */
  _resettle() {
    if (!this.pending.length || !this.ref) return false;
    const now = this.player.ctx.currentTime;
    let from = Infinity;
    this.pending = this.pending.filter((c) => {
      if (c.when <= now + 0.002) return c.when > now - 0.2;          // already sounding / sounded: leave it (forgotten 0.2 s after it sounded)
      if (Math.abs(this._timeOf(c.time) - c.when) <= 0.002) return true;
      try { c.g.disconnect(); } catch { /* already disconnected */ }
      from = Math.min(from, c.time);
      return false;
    });
    if (from < Infinity) this.until = Math.min(this.until, from - 1e-6);
    return from < Infinity;
  }
  _run() {
    const want = this.on && this.player.playing;
    if (want && !this.timer) { this.held = true; this.timer = setInterval(() => this._tick(), EVERY); }      // starting to play / metronome turned on: wait for the first mark first
    else if (!want && this.timer) { clearInterval(this.timer); this.timer = 0; this._restart(); this.lastTick = 0; }      // stopped: cancel the scheduled clicks that have not sounded (or a few more would sound after pausing)
  }
  _tick() {
    const p = this.player, ctx = p.ctx;
    if (!this.on || !p.playing) { this._run(); return; }
    if (!ctx || !this.ref || !this.grid || !(this.grid.bpm > 0)) return;
    // With the page in the background or on the lock screen, the browser throttles timers to once a second: schedule more by "how long since the last run", or the beats in between are all missed
    const stamp = performance.now(), gap = this.lastTick ? (stamp - this.lastTick) / 1000 : EVERY / 1000;
    this.lastTick = stamp;
    const ahead = Math.min(3, Math.max(AHEAD, gap * 2 + 0.1));
    if (this.held) { if (this.waitMark && this.waitMark()) return; this.held = false; }       // the first dot has not been drawn yet: stay silent
    this.ahead = ahead;
    this._schedule();
  }
  /** schedule the beats of the next ahead seconds (already scheduled ones are not rescheduled) */
  _schedule() {
    const ctx = this.player.ctx;
    if (!ctx || !this.ref || !this.grid || !(this.grid.bpm > 0)) return;
    const now = ctx.currentTime, pos = this._posAt(now), end = this.player.duration;
    let to = this._posAt(now + (this.ahead || AHEAD));
    if (end > 0) to = Math.min(to, end);                                       // nothing after the song ends (so there is no extra click in the fraction of a second before it stops)
    if (!(to > pos)) return;                                                    // not sounding yet (buffering): the position is not moving, schedule nothing yet
    const from = Math.max(pos, this.until);
    // This stretch wraps around. Judged by the last reported position, not by pos: from the moment the wrap is heard until the report that shows it, the timeline here
    // runs straight on past b, and that stretch too is "the beats after a" (a position really beyond the range is reported beyond it, and nothing wraps then)
    const L = this.loop && this.ref.pos < this.loop.b + JUMP && to > this.loop.b ? this.loop : null;
    for (const b of beatsBetween(this.grid, from, L ? L.b : to, this.offset)) {
      const when = this._timeOf(b.time);
      if (when >= now - 0.003 && when < Infinity) this._click(when, b.accent, b.time);         // beats just missed are not made up: a late click is more confusing than none
    }
    // the clicks after the wrap: beats after a in the song, placed after b in time (the timeline keeps counting straight on, and shifts back as a whole when the reported position really goes back; see progress)
    if (L) {
      const len = L.b - L.a;
      for (let lap = L.b + Math.max(0, Math.floor((from - L.b) / len)) * len; lap < to; lap += len) {
        for (const b of beatsBetween(this.grid, L.a, Math.min(L.b, L.a + (to - lap)), this.offset)) {
          const lin = lap + (b.time - L.a);
          if (lin < from) continue;
          const when = this._timeOf(lin);
          if (when >= now - 0.003 && when < Infinity) this._click(when, b.accent, lin);
        }
      }
    }
    this.until = Math.max(this.until, to);
    this.pending = this.pending.filter((c) => c.when > now - 0.2);
  }
  _click(when, accent, time) {
    const ctx = this.player.ctx, bus = this.player.clickBus;
    if (!bus || this.vol <= 0) return;
    const osc = ctx.createOscillator(), g = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = accent ? 1760 : 1175;
    const peak = this.vol * (accent ? 0.55 : 0.4), t0 = Math.max(ctx.currentTime, when);
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(peak, t0 + 0.001);
    g.gain.exponentialRampToValueAtTime(0.0008, t0 + 0.05);
    osc.connect(g).connect(bus);
    osc.start(t0); osc.stop(t0 + 0.06);
    this.pending.push({ when: t0, time, g });
  }
}
