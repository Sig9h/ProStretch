// playback.js — playing: the play button and what the user wants (playing or not), previous / next, seeking, sending parameters and gain to the engine,
// carrying on where the last session stopped, opening a new sound card when the system keeps the old one, the system's playback controls (media-controls.js), fitting the bottom row.
// Loading a song is track-loader.js; the play order and play modes are play-queue.js.
// Other classes are reached as this.xxx (see part.js); start-up work goes in boot…, called in order by app.js.
import { Library } from "../library/library.js";
import { Player } from "../audio/player.js";
import { Metronome } from "../audio/metronome.js";
import { haptic } from "../platform/haptics.js";
import { t as tr } from "../platform/i18n.js";
import { PlaySession } from "../library/session.js";
import { MediaControls } from "../platform/media-controls.js";
import { callNative, platform } from "../platform/native.js";
import { note as diagNote } from "../platform/diag.js";
import { $ } from "./dom.js";
import { engineParams, normalizeGain } from "../core.js";
import { MODE_SHORT } from "./app-const.js";
import { Part } from "./part.js";

export class Playback extends Part {
  #wantPlaying = false;            // whether the user wants it to be playing (loading counts as "playing")
  #reviving = false;               // a new sound card is being opened (reviveAudio)
  loopGuardAt = 0;
  cushionTimer = 0;
  fitCtx = null;                   // the canvas context fitBar measures text with
  get wantPlaying() { return this.#wantPlaying; }
  boot1() {
    this.app.lib = new Library({ workers: (navigator.hardwareConcurrency || 2) >= 6 && !/Mobi|Android|iPhone|iPad/i.test(navigator.userAgent) ? 2 : 1 });
    this.app.player = new Player();
    this.app.metro = new Metronome(this.player);
    // playback controls on the lock screen / notification / headphones (media-controls.js). Everything it needs is asked for when needed, so it can be built here (the functions and variables below exist by the time they are used)
    this.app.media = new MediaControls({
      player: this.player, cover: (t) => this.lib.coverOf(t),
      current: () => this.loader.current, wantPlaying: () => this.#wantPlaying, tempo: () => (this.loader.current ? engineParams(this.loader.current, this.settings).tempo || 1 : 1),
      togglePlay: () => this.togglePlay(), next: () => this.playNext(), prev: () => this.playPrev(),
      seek: (pos) => this.seekTo(pos),
      resync: () => this.metro.resync(), onposition: () => this.saveSession(), prof: (name, fn) => this.loader.prof(name, fn),
      revive: (why) => this.reviveAudio(why),
    });
    this.player.onended = () => {
      // repeat one: this song starts over (tapping "next" still changes songs)
      if (this.queue.flags().one && this.loader.current && this.#wantPlaying && this.player.length) { this.seekTo(0); this.player.play(); return; }
      this.playNext();
    };
    // every jump, whoever asked for it: the wave animation and the loop hear about it
    this.player.onseek = (sec) => { this.spectrum.seeked(); this.detailView.seeked(sec); };
    this.player.onerror = (msg) => this.nowBar.setStatus(msg, true);
  }
  boot2() {
    document.addEventListener("visibilitychange", this.applyQuiet);
    document.addEventListener("visibilitychange", this.applyCushion);
    // recording and recognising live in PlaySession in session.js; this is "continuing" (which needs the player)
    // Android app: after the web process dies the UI is rebuilt entirely and sessionStorage is lost with it; a second copy is kept in the app process (see session.js)
    this.app.session = new PlaySession(platform() === "android" ? { mirror: {
      put: (json) => { callNative("ProStretchFolder", "sessionPut", { json }).catch(() => {}); },
      take: () => callNative("ProStretchFolder", "sessionTake", {}).then((r) => (r && r.json) || null),
    } } : {});
    $("play").onclick = this.tapPlay;
    $("next").onclick = () => { haptic("light"); this.nudge($("next"), 1); if (this.lib.tracks.length) this.playNext(); };
    $("prev").onclick = () => { haptic("light"); this.nudge($("prev"), -1); if (this.lib.tracks.length) this.playPrev(); };
    {
      let raf = 0;
      const later = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; this.fitBar(); }); };
      new ResizeObserver(later).observe($("bar"));
      new MutationObserver(later).observe($("bar"), { childList: true, subtree: true, characterData: true });      // language changed: the text was replaced
    }
  }
  /** stop (not a pause pressed by the user: the system refuses sound, loop points need adjusting…): sound stops, the button returns to "play", the system is told */
  halt() { this.#wantPlaying = false; this.player.pause(); this.nowBar.updatePlayIcon(); this.syncMediaState(); }
  /** stop everything: before a new batch of songs. What is loading is discarded, the pre-decoded one released, and there is no "song playing" any more */
  stopAll() {
    this.loader.cancelLoad();
    this.#wantPlaying = false;
    if (this.player.ctx) this.player.pause();
    this.metro.setGrid(null);
    this.nowBar.updatePlayIcon();
    this.syncMediaState();
  }
  /** the next song; at the end of the queue everything stops, and "where playback was" is forgotten so that play starts the queue from its beginning */
  playNext() { const t = this.queue.nextPlayable(1); if (t) this.loader.playTrack(t, { autoplay: true, dir: 1 }); else { this.stopAll(); this.session.clear(); this.nowBar.setStatus("Finished"); } }
  playPrev() {
    if (this.loader.current && this.player.position > 3) { this.seekTo(0); return; }
    const t = this.queue.nextPlayable(-1);
    if (t) this.loader.playTrack(t, { autoplay: true, dir: -1 });
  }
  // The loop's safety net: the loop is on and the song playing, but the position reported by the playback thread is already past the out point (whichever path missed the "jump back to the in point"): pull it back to the in point.
  // A normal wrap never reports a position past the out point; seeking past the out point turns the loop off first (seeked in detail-view.js), so it never gets here
  loopGuard(sec) {
    if (!this.detailView.loopOn || this.detailView.loopA == null || this.detailView.loopB == null || !this.player.playing || sec <= this.detailView.loopB + 0.3) return;
    const now = performance.now();
    if (now - this.loopGuardAt < 600) return;
    this.loopGuardAt = now;
    this.seekTo(this.detailView.loopA);
  }
  /** jump to second sec. Every seek goes through here: the playback thread, the metronome, the time on screen and the system's progress bar all follow */
  seekTo(sec) {
    if (!this.player.length) return;
    this.player.seek(sec); this.metro.resync(sec); this.nowBar.updateTime(sec); this.syncPositionState();
  }
  /** page in the background with the metronome off: nobody watches progress, so the playback thread reports less often (with the metronome on it needs progress to align beats, so it reports as usual) */
  applyQuiet() { this.player.setQuiet(document.hidden && !this.settings.metro); }
  // in the background, and for the first two seconds after returning: let the render thread build a thicker buffer (see WATER_CUSHION in render-worker.js);
  // the moment of returning to the foreground the UI must redraw and is very busy, and without a thicker buffer the sound often drops out with it
  applyCushion() {
    clearTimeout(this.cushionTimer);
    if (document.hidden) this.player.setCushion(true);
    else this.cushionTimer = setTimeout(() => this.player.setCushion(false), 2000);
  }
  saveSession() { return this.session.save(this.loader.current, this.player.position, this.#wantPlaying); }
  /** the last song (still in this batch, not expired) → { track, pos, live }; otherwise null */
  lastSession() { return this.session.last(this.lib.tracks); }
  /** continue from the last position (autoplay = false: load and stay there). Returns whether it picked up */
  async resumeSession(autoplay = true) {
    const s = this.lastSession();
    if (!s || this.loader.current) return false;
    await this.loader.playTrack(s.track, { autoplay });
    if (this.loader.current !== s.track) return false;
    if (s.pos > 2 && s.pos < this.player.duration - 5) this.seekTo(s.pos);
    return true;
  }
  togglePlay() {
    if (!this.loader.current) {
      if (this.lastSession()) { this.resumeSession(true); return; }
      const first = this.queue.nextPlayable(1);                  // with no song current this is the first playable one in the play order, in any mode
      if (first) this.loader.playTrack(first);
      return;
    }
    diagNote(`audio: ${this.player.playing || this.#wantPlaying ? "pause" : "play"} pressed · ${this.media.snapshot()}`);
    if (this.player.playing || this.#wantPlaying) { this.#wantPlaying = false; this.player.pause(); }
    else {
      this.#wantPlaying = true;
      // the system took the sound card away (another app's video, a call) and it is still held: pressing play opens a new one, here within the tap
      if (!(this.audioHeld() && this.reviveAudio("play pressed"))) this.player.init().then(() => { if (this.player.length) { this.player.play(); this.metro.resync(); } });
    }
    this.nowBar.updatePlayIcon();
    this.syncMediaState();
  }
  /** the app is in front of the user but the system still holds the sound card: "interrupted", or "running" with a clock that stands still (iOS: after another app's video or a call; resuming it can fail for good) */
  audioHeld() { const ctx = this.player.ctx; return !!ctx && (ctx.state === "interrupted" || this.media.stalled) && !document.hidden; }
  /**
   * The sound card will not come back: close it, open a new one, and carry on with the current song from the same place (playing or paused, as it was).
   * Without this every control looks dead: play, next and the headphone buttons all act on a sound card that never runs again.
   * Called when play is pressed while the system holds the sound card, and by the watchdog in media-controls.js after several seconds without sound
   */
  reviveAudio(why) {
    const t = this.loader.current, ctx = this.player.ctx;
    if (!t || !ctx || this.#reviving) return false;
    this.#reviving = true;
    const pos = this.player.position || 0, loop = this.detailView.loopState();
    diagNote(`audio: sound card ${ctx.state}, opening a new one (${why}) at ${pos.toFixed(1)} s`);
    this.player.destroy(); this.player.renewSession();
    this.loader.playTrack(t, { autoplay: this.#wantPlaying }).then(() => {
      if (this.loader.current !== t) return;
      this.detailView.restoreLoop(loop);                           // loading a song clears its A–B loop: the same song carries on with it
      if (pos > 1 && pos < this.player.duration - 1) this.seekTo(pos);
      this.syncMediaState();                                       // iOS app: closing a sound card can stop the app's own silent engine (WebKit bug 205599); this asks for it again
      diagNote(`audio: new sound card ${this.player.ctx ? this.player.ctx.state : "missing"}`);
    }).catch(() => {}).finally(() => { this.#reviving = false; });
    return true;
  }
  /** convert the settings and this song's BPM into engine parameters and send them; also refresh the BPM-related text in the UI */
  applyParams() {
    const p = engineParams(this.loader.current, this.settings);
    this.player.setParams(p);
    this.metro.setTempo(p.tempo);
    this.metro.setGrid(this.beats.gridOf(this.loader.current), this.beats.offsetOf(this.loader.current) / 1000);          // the sync switch, target BPM or half-time alignment changed: the beat density may change too
    this.nowBar.updateBpmBadge();
    this.queueMediaSync(false, false, 500);                       // the tempo changed: the speed of the lock-screen progress bar changes too; wait until turning stops (this step is slow on phones, see syncMediaState)
    this.tempo.refreshSpeedText();
    if (document.body.classList.contains("detail-mode")) this.detailView.renderLoop();      // the loop's length is written in post-tempo-change time
  }
  applyGain() { this.player.setGain(this.settings.normalize && this.loader.current ? normalizeGain(this.loader.current.lufs) : 1); }
  // a medium one when starting to play, a light one when stopping
  tapPlay() { if (this.lib.tracks.length) haptic(this.#wantPlaying || this.player.playing ? "light" : "medium"); this.togglePlay(); }
  /** previous / next: the icon darts in that direction and springs back */
  nudge(btn, dir) {
    const svg = btn.querySelector("svg");
    if (svg && svg.animate && !matchMedia("(prefers-reduced-motion: reduce)").matches)
      svg.animate([{ transform: "none" }, { transform: `translateX(${9 * dir}px)`, offset: 0.3 }, { transform: "none" }], { duration: 480, easing: "cubic-bezier(.2, 1.4, .4, 1)" });
  }
  // The bottom row: the capsules at both ends carry text (play mode, "Settings"). When it does not fit (narrow screens, larger text, longer words in other languages) the ends shrink to icon-only circles;
  // it measures "how wide the three pieces need to be" against the row's actual width, rather than guessing by device. Remeasured when the text, window or language changes
  fitBar() {
    const bar = $("bar"), group = bar.querySelector(".tp-group");
    if (!group) return;
    bar.classList.remove("compact");
    // Both are equally wide, sized for the longest text they could show (the four play modes, "Settings"), so changing text never makes the buttons change width.
    // Icon and text sit right next to each other, centred together in the button (no reserved space for text: otherwise shorter text would leave a gap from the icon and look misaligned)
    const mb = $("modeBtn"), lb = $("menuBtn"), ml = $("modeLabel"), ll = $("menuLabel");
    mb.style.width = lb.style.width = ml.style.minWidth = ll.style.minWidth = "";
    const cs = getComputedStyle(ml), c = this.fitCtx || (this.fitCtx = document.createElement("canvas").getContext("2d"));
    c.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const widest = (xs) => Math.ceil(Math.max(...xs.map((x) => c.measureText(tr(x, ml)).width)) + 1);
    const side = Math.max(mb.offsetWidth - ml.offsetWidth + widest(Object.values(MODE_SHORT)), lb.offsetWidth - ll.offsetWidth + widest(["Settings"]));
    const gap = parseFloat(getComputedStyle(bar).columnGap) || 0;
    const need = 2 * side + group.offsetWidth + gap * 2;      // both sides take the same width, so the middle group is exactly centred
    if (need > bar.clientWidth + 0.5) bar.classList.add("compact");
    else mb.style.width = lb.style.width = `${side}px`;
  }
  // all in MediaControls in media-controls.js (media is built at the top together with the player); these are thin wrappers
  updateMediaSession(t) { return this.media.update(t); }
  syncMediaState() { this.media.syncState(); }
  syncPositionState() { this.media.syncPosition(); }
  queueMediaSync(force = false, state = false, delay = 300) { this.media.queue(force, state, delay); }
  /** the system refuses sound while the app is in the background: still wanted, the lock screen shows "play", and returning to the app carries on */
  hold() { this.media.hold(this.player.ctx); }
  /** carry on playing (the opposite of halt: after adjusting loop points and the like, back to playing as before) */
  resume() { this.#wantPlaying = true; this.player.init().then(() => { if (this.player.length && this.#wantPlaying) { this.player.play(); this.metro.resync(); } }); this.nowBar.updatePlayIcon(); this.syncMediaState(); }
  /** whether the user wants it to be playing (set on song change by whether it should autoplay) */
  intend(on) { this.#wantPlaying = !!on; }
}

Playback.uses = ["beats","detailView","loader","nowBar","queue","spectrum","tempo"];
Playback.shares = ["lib","media","metro","player","session","settings"];
