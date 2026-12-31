// media-controls.js — playback controls on the lock screen / notification / headphones: tells the system "what is playing, whether it plays, where it is, how fast", takes the keys pressed on the system side,
// and resumes after being interrupted by other sound. Several rules here answer behaviour seen on real devices (noted at each place) that the simulator and the emulator do not show; there is no systematic device test, so try any change on a real device.
//
//   const media = new MediaControls({ player, cover, current, wantPlaying, tempo, togglePlay, next, prev, seek, resync, onposition, revive, prof });
//   media.update(track)        the song changed: report title and cover
//   media.syncState()          playing / stopped changed
//   media.syncPosition()       position / speed changed (seek, tempo change)
//   media.queue(force, state, delay)   batch up and sync later (while turning knobs)
//   media.resume()             resume after an interruption
//
// Everything needed is asked for when needed (current() / wantPlaying() / tempo()): this class does not store "which song is playing" itself.
import { nativeKeepAlive, nativeNowPlaying, isIos, isNative, platform } from "./native.js";
import { note as diagNote } from "./diag.js";
import { wavHeader } from "../audio/wav.js";

// Chrome refuses audio below 3 kHz ("no supported streams"): the element then never plays, the page gets no media session, and the keyboard's media keys go to another tab
const SILENT_HZ = 4000;
/** a silent WAV: 4 kHz, 8-bit mono (4 KB a second) */
function silentWav(sec) {
  const n = Math.round(SILENT_HZ * sec);
  return new Blob([wavHeader(1, n, SILENT_HZ, 8), new Uint8Array(n).fill(128)], { type: "audio/wav" });      // silence in 8-bit PCM is 128
}

export class MediaControls {
  /**
   * @param {object} o
   * @param {import("../audio/player.js").Player} o.player
   * @param {(t: any) => Promise<Blob | null>} o.cover          the song's embedded cover image
   * @param {() => any} o.current                               the song playing / loading (none = null)
   * @param {() => boolean} o.wantPlaying                       whether the user wants it to be playing
   * @param {() => number} o.tempo                              the actual current tempo multiplier
   * @param {() => void} o.togglePlay @param {() => void} o.next @param {() => void} o.prev
   * @param {(sec: number) => void} o.seek                      the system side seeked: jump there (with the metronome and the time on screen)
   * @param {() => void} o.resync                               playback restarted: realign the metronome
   * @param {() => void} o.onposition                           called whenever the position is reported to the system (to record "where it was")
   * @param {((why: string) => boolean) | null} [o.revive]      open a new sound card when the current one cannot be brought back (why goes to the diagnostic log); returns whether it did (see reviveAudio in playback.js)
   * @param {(name: string, fn: () => any) => any} [o.prof]     the debug panel's stall recorder (called directly if absent)
   */
  constructor({ player, cover, current, wantPlaying, tempo, togglePlay, next, prev, seek, resync, onposition, revive = null, prof = (_n, fn) => fn() }) {
    Object.assign(this, { player, cover, current, wantPlaying, tempo, togglePlay, next, prev, seek, resync, onposition, revive, prof });
    this.artCache = new Map();
    this.defaultArt = null;
    this.syncTimer = 0; this.syncForce = false; this.syncStateFlag = false;
    this.silentEl = null; this.silentLen = 0; this.pendingSeek = null; this.silentIdle = 0; this.silentFails = 0; this.silentSwaps = 0; this.silentTaken = false;
    this.leftAt = 0; this.lostOnLeaving = false;
    this.positionTimer = 0;
    // Android app: the system audio controls come from the native side (see nativeNowPlaying in native.js). The cover is only sent when it changes (a few tens of KB per image, not cheap over the bridge)
    this.nowArt = { id: "", src: null }; this.nowArtSent = null;
    this.resumeTimer = 0;
    this._listen();
  }

  /**
   * The cover for the lock screen / notification: a JPEG scaled to 512 px wide, as a data: URL (the system cannot fetch the page's blob: URLs for covers).
   * The embedded original cannot be passed whole: a 2000 px cover becomes 3 MB of text, and handing it to the system freezes the UI for hundreds of ms
   * (measured in the simulator as stalls of 176 and 413 ms right after a song change; longer on phones, the "whole UI freezes when changing songs").
   * If it cannot be scaled (old browsers without sized createImageBitmap), the list thumbnail is used, not the original. The last few are kept so switching back and forth does not redo them.
   */
  async artworkOf(t) {
    const artCache = this.artCache;
    if (artCache.has(t)) return artCache.get(t);
    let art = null;
    try {
      const blob = await this.cover(t);
      if (blob && typeof createImageBitmap === "function") {
        const bmp = await createImageBitmap(blob, { resizeWidth: 512, resizeQuality: "medium" });
        const cv = document.createElement("canvas");
        cv.width = bmp.width; cv.height = bmp.height;
        cv.getContext("2d").drawImage(bmp, 0, 0);
        if (bmp.close) bmp.close();
        const small = await new Promise((resolve) => cv.toBlob(resolve, "image/jpeg", 0.85));
        const src = small && await new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = () => resolve(null); r.readAsDataURL(small); });
        if (src) art = [{ src, sizes: `${cv.width}x${cv.height}`, type: "image/jpeg" }];
      }
    } catch { /* cannot scale: use the thumbnail */ }
    artCache.set(t, art);
    while (artCache.size > 6) artCache.delete(artCache.keys().next().value);
    return art;
  }
  /** the song changed: report title and cover to the system */
  async update(t) {
    // Android's WebView has no Media Session (navigator.mediaSession does not exist): the system controls come from the native side, but the cover still has to be prepared here and sent
    const hasMs = "mediaSession" in navigator;
    if (!hasMs && platform() !== "android") return;
    const small = t.thumb ? [{ src: t.thumb, sizes: "96x96", type: "image/jpeg" }] : await this.defaultArtwork();
    if (t !== this.current()) return;
    const set = (artwork) => { this.noteNowArt(t, artwork); if (!hasMs) return; try { this.prof(`metadata(${Math.round((artwork[0] && artwork[0].src ? artwork[0].src.length : 0) / 1024)}K)`, () => { navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist || "", album: t.dir || "", artwork }); }); } catch {} };
    // report title and cover with the list thumbnail first; the large image (reading the embedded cover, scaling to 512, encoding) waits until the busy moment of the song change is over;
    // all of this runs on the main thread, and squeezed into the song change it would make the UI stutter
    set(this.artCache.get(t) || small);
    this.registerActions();
    this.prof("syncMedia", () => this.syncState());
    if (!this.artCache.has(t)) setTimeout(async () => { if (t !== this.current()) return; const big = await this.artworkOf(t); if (big && t === this.current()) set(big); }, 900);
  }
  /** the default cover for the lock screen / notification: default-cover.svg drawn as a 512 PNG (many systems do not accept SVG covers), drawn once */
  defaultArtwork() {
    this.defaultArt ||= new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const c = document.createElement("canvas"); c.width = c.height = 512;
          c.getContext("2d").drawImage(img, 0, 0, 512, 512);
          resolve([{ src: c.toDataURL("image/png"), sizes: "512x512", type: "image/png" }]);
        } catch { resolve([]); }
      };
      img.onerror = () => resolve([]);
      img.src = new URL("../default-cover.svg", import.meta.url).href;
    });
    return this.defaultArt;
  }

  /**
   * Tell the system (lock screen / notification) "whether it plays, where it is, how fast".
   * On iPhone this takes 0.8–1.6 s and blocks the main thread: doing it on the spot for every knob turn and song change would make the picture stutter and song changes freeze for a second or two. So:
   *   · in the app it is not done on the spot: changes are batched and done once after the current action (turning a knob, the song-change animation) is over (queue);
   *   · in the browser it is still done on the spot (Safari requires the first playback to happen within the user's tap, and it is not slow in the browser);
   *   · every small step inside is timed (the slow line of the debug panel), so if it is still slow you can see which step.
   */
  queue(force = false, state = false, delay = 300) {
    this.syncForce = this.syncForce || force; this.syncStateFlag = this.syncStateFlag || state;
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => this._run(), delay);
  }
  _run() {
    clearTimeout(this.syncTimer); this.syncTimer = 0;
    const force = this.syncForce, state = this.syncStateFlag; this.syncForce = this.syncStateFlag = false;
    this.syncSilent(force);
    if (state) this._declare(this.wantPlaying() && !this.held ? "playing" : "paused");
    this._pushPosition();
  }
  /**
   * Tell the system playing / paused. On iOS "playing" only while the silent element plays: said without it, WebKit counts the media session as a sound of its own,
   * and from then on calls the "pause" handler at every interruption (see _pauseKey). Once the element starts, its "playing" event says it
   */
  _declare(want) {
    if (!("mediaSession" in navigator) || navigator.mediaSession.playbackState === want) return;
    if (want === "playing" && isIos() && (!this.silentEl || this.silentEl.paused)) return;
    this.prof("ms.state", () => { navigator.mediaSession.playbackState = want; });
  }
  /** playing / stopped changed */
  syncState() {
    const wantPlaying = this.wantPlaying();
    nativeKeepAlive(wantPlaying);                           // iOS app: while a song plays, make the app's own process "play" too (see native.js)
    // The moment playback starts (the silent element is not playing yet) it is done on the spot: it must start together with the sound card within the user's tap.
    // deferring it means no sound for over ten seconds after choosing the first song when the app is opened on a real device
    const starting = wantPlaying && (!this.silentEl || this.silentEl.paused);
    if (isNative() && !starting) { this.queue(true, true); return; }
    this.syncForce = this.syncStateFlag = true;
    this._run();
  }
  /**
   * A silent <audio> (inaudible) that plays along with the song and stops when it pauses.
   * Songs are played by Web Audio; systems only show lock-screen / notification play buttons for "a media element that is really playing", and are less likely to stop the page in the background.
   * With it, iPhone (Safari and the app) gets play / pause / previous / next on the lock screen, and Chrome on Android gets a media notification.
   *
   * It is as long as the song and its position and speed follow the song (no looping): iOS reads the lock-screen progress from this element, not only from setPositionState.
   * With a short looping silence (say 6 s), the lock-screen progress bar would cycle between 0:00 and 0:06 and be pulled back to the real position by setPositionState every 15 s,
   * jumping back and forth, and right after locking it would show --:-- (reproducible in Safari in the iOS simulator).
   * The silent file is generated on the spot: at least 10 minutes (2.4 MB); for longer songs a new one is generated at the song's length.
   *
   * Align the silent element with the song's current position, speed and play state. force = align the position however small the difference (song change, seek, play / pause)
   */
  syncSilent(force = false) {
    if (!("mediaSession" in navigator)) return;
    const player = this.player, current = this.current(), wantPlaying = this.wantPlaying(), prof = this.prof;
    if (!wantPlaying) this.held = false;                                                        // a real pause ends "held" (see hold)
    const dur = player.duration || (current && current.duration) || 0;
    if (!this.silentEl) this._makeSilent();
    const silentEl = this.silentEl;
    if (this.silentLen < dur + 5 || !silentEl.src) {                                           // not long enough: regenerate at the song's length (at least 10 minutes)
      const len = Math.max(600, Math.ceil((dur + 60) / 60) * 60);
      if (silentEl.src) URL.revokeObjectURL(silentEl.src);
      if (silentEl.networkState !== 0) this.silentSwaps++;         // this empties the element too: see "emptied" in _makeSilent
      prof("sil.src", () => { silentEl.src = URL.createObjectURL(silentWav(len)); }); this.silentLen = len; force = true;
    }
    const el = silentEl, pos = Math.max(0, Math.min(this.silentLen - 1, player.position || 0));
    const rate = Math.min(4, Math.max(0.25, this.tempo()));
    if (Math.abs(el.playbackRate - rate) > 1e-3) prof("sil.rate", () => { el.defaultPlaybackRate = rate; el.playbackRate = rate; });
    const seek = () => { const off = prof("sil.time", () => Math.abs(el.currentTime - pos)); if (force || off > 0.75) prof("sil.seek", () => { try { el.currentTime = pos; } catch { /* cannot seek yet */ } }); };
    if (el.readyState >= 1) { this.pendingSeek = null; seek(); } else this.pendingSeek = seek;
    // do not call again when it is already playing / already stopped
    if (wantPlaying && !this.held) { if (el.paused && (force || !this.silentTaken)) prof("sil.play", () => this._playSilent()); } else if (!el.paused) prof("sil.pause", () => el.pause());
  }
  _makeSilent() {
    this.silentEl = new Audio();
    this.silentEl.setAttribute("playsinline", ""); this.silentEl.preload = "auto";
    // no "preserve pitch" algorithm when the speed changes: this is inaudible silence, and that algorithm would only be wasted work (the system reconfigures it on every speed change)
    try { this.silentEl.preservesPitch = false; this.silentEl.webkitPreservesPitch = false; } catch { /* old browsers lack this switch */ }
    this.silentEl.addEventListener("error", () => diagNote(`audio: the silent element cannot load (${this.silentEl.error ? this.silentEl.error.message : "no reason given"}): no media keys`));
    this.silentEl.addEventListener("play", () => this.registerActions());
    // Paused from outside while the song goes on: outside iOS (where the sound card is interrupted too) that is another app taking the audio focus. It keeps it until the user does something here
    // or the browser starts the element again: starting it unasked would stop the other app's sound
    this.silentEl.addEventListener("pause", () => { const el = this.silentEl; if (!isIos() && el.paused && !el.ended && this.wantPlaying() && !this.held) this.silentTaken = true; });
    this.silentEl.addEventListener("playing", () => { this.silentTaken = false; this.registerActions(); if (this.wantPlaying() && !this.held) this._declare("playing"); });      // it just became "now playing": see registerActions
    this.silentEl.addEventListener("ended", () => { if (this.wantPlaying()) this.syncSilent(true); });     // reached its end (the song is longer than estimated): keep aligning
    // Emptied though its file was not changed here: WebKit's sound process was restarted and the element loads again. That is the only sign of it: the sound card keeps saying "running",
    // but the new process has forgotten the "playback" session, and the song would stop every time the app is left (see renewSession in player.js)
    this.silentEl.addEventListener("emptied", () => {
      this.silentTaken = false;
      if (this.silentSwaps > 0) { this.silentSwaps--; return; }
      diagNote(`audio: the system restarted the page's sound, declaring playback again · ${this.snapshot()}`);
      this.player.renewSession();
    });
    // Aligning the position before it has loaded: remember the last requested target (pendingSeek) and align once it has loaded.
    // A "fire once" listener cannot be attached every time: if the element never finishes loading (in some environments the silent element cannot load) none of them fire and they keep piling up.
    this.silentEl.addEventListener("loadedmetadata", () => { const seek = this.pendingSeek; this.pendingSeek = null; if (seek) seek(); });
  }
  /** start the silent element; a refusal is written to the diagnostic log once, until it plays again (see keepSilent) */
  _playSilent() {
    this.silentEl.play().then(() => { this.silentFails = 0; }, (err) => {
      if (err && err.name === "AbortError") return;             // stopped again before it started
      if (++this.silentFails === 1) diagNote(`audio: the silent element was refused (${err ? err.name : "no reason given"}) · ${this.snapshot()}`);
    });
  }
  /**
   * The song sounds but the silent element stands still: start it again. Nothing is wrong to hear, but without it the page has no lock-screen controls.
   * It gets there when play() was refused (a browser that wants a tap first) or the system paused it alone. Called every second in the foreground, and within every tap, since that is when a browser that refused allows it.
   * Not in the background, and not after another app took the audio focus (silentTaken): starting it then could take the sound back from that app
   */
  keepSilent(tap = false) {
    const el = this.silentEl, ctx = this.player.ctx;
    if (document.hidden || !el || !el.paused || el.ended || !this.wantPlaying() || this.held || !this.player.playing || !ctx || ctx.state !== "running") { this.silentIdle = 0; return; }
    // two checks in a row: it may be just about to start. Still not playing after a few tries: every five seconds is enough
    if (!tap && (this.silentTaken || ++this.silentIdle < 2 || (this.silentIdle > 6 && this.silentIdle % 5))) return;
    this.syncSilent(true);
  }
  /** position / speed changed (seek, tempo change): batched before telling the system in the app, on the spot in the browser */
  syncPosition() {
    if (isNative()) { this.queue(false, false); return; }
    this._run();
  }
  noteNowArt(t, artwork) {
    if (platform() !== "android" || t !== this.current()) return;
    const src = artwork && artwork[0] && typeof artwork[0].src === "string" && artwork[0].src.startsWith("data:") ? artwork[0].src : null;
    this.nowArt = { id: `${t.key}:${src ? src.length : 0}`, src };
    this.pushNowPlaying();
  }
  pushNowPlaying() {
    if (platform() !== "android") return;
    const current = this.current(), player = this.player;
    if (!current) { if (this.nowArtSent != null) { this.nowArtSent = null; nativeNowPlaying(null); } return; }
    const info = { title: current.title || "", artist: current.artist || "", album: current.dir || "", duration: player.duration || current.duration || 0,
      position: Math.max(0, player.position || 0), rate: this.tempo(), playing: !!this.wantPlaying(), artId: this.nowArt.id };
    if (this.nowArt.id !== this.nowArtSent) { this.nowArtSent = this.nowArt.id; if (this.nowArt.src) info.art = this.nowArt.src; }
    nativeNowPlaying(info);
  }
  /**
   * The lock-screen / notification progress bar: duration, position, speed (the tempo multiplier). Without it the lock screen only shows the title, and progress shows --:--.
   * The call that actually reports it (from _run). While playing, aligned again every 15 s (the small difference that builds up between the silent element and the song)
   */
  _pushPosition() {
    clearTimeout(this.positionTimer);
    this.prof("session", () => this.onposition());
    this.pushNowPlaying();
    if (this.wantPlaying()) this.positionTimer = setTimeout(() => this.queue(false, false, 0), 15000);
    this.prof("ms.actions", () => this.registerActions());      // the regular position report also renews the keys (see registerActions)
    if (!("mediaSession" in navigator) || typeof navigator.mediaSession.setPositionState !== "function") return;
    const player = this.player, current = this.current();
    const duration = player.duration || (current && current.duration) || 0;
    this.prof("ms.position", () => {
      try {
        if (!current || !(duration > 0)) { navigator.mediaSession.setPositionState(); return; }
        navigator.mediaSession.setPositionState({ duration, position: Math.min(duration, Math.max(0, player.position || 0)), playbackRate: this.tempo() });
      } catch { /* some browsers reject certain values: then no progress is shown */ }
    });
  }
  /**
   * Resume: after an interruption by another sound (a call, another app playing video), the system stopped the sound card and the silence, while this side is still "playing".
   * When it is called: when the app says the interruption ended (see native.js / the prostretchaudio event of ProStretchFolderPlugin), when returning to the foreground, when play is pressed on the lock screen.
   * Not right after being stopped: that would take the sound back from the other app. If the system does not allow it yet, retry a few times a little later
   */
  resume(tries = 4) {
    clearTimeout(this.resumeTimer);
    const player = this.player, ctx = player.ctx, silentEl = this.silentEl;
    if (!this.wantPlaying() || !ctx) return;
    this.held = false;
    // It was playing fine all along (the usual return from the background, unlocking the screen): touch nothing. Realigning the silent element and telling the native side "playing" again here
    // makes the sound drop out briefly every time the app returns to the foreground on a real device
    if (ctx.state === "running" && player.playing && silentEl && !silentEl.paused) return;
    if (ctx.state !== "running") ctx.resume().catch(() => {});
    nativeKeepAlive(true);
    this.syncSilent(true);
    if (!player.playing && player.length) { player.play(); this.resync(); }
    this._declare("playing");
    if (tries > 0) this.resumeTimer = setTimeout(() => { if (this.wantPlaying() && (ctx.state !== "running" || (this.silentEl && this.silentEl.paused))) this.resume(tries - 1); }, 700);
    else this.resumeTimer = setTimeout(() => this.hold(ctx), 700);                 // refused every time: in the background the lock screen shows "play" again, for another try
  }

  /** one line for the diagnostic log: what the sound card, the player and the silent element each say right now */
  snapshot() {
    const p = this.player, ctx = p.ctx, el = this.silentEl;
    return `card ${ctx ? `${ctx.state} ${ctx.currentTime.toFixed(1)}` : "none"}, want ${this.wantPlaying() ? "play" : "pause"}, player ${p.playing ? "playing" : "stopped"} ${(p.position || 0).toFixed(1)} s, silent ${el ? `${el.paused ? "paused" : "playing"} ${el.currentTime.toFixed(1)}` : "none"}${document.hidden ? ", hidden" : ""}`;
  }
  /**
   * Tell the system which keys the lock screen / headphones may send here.
   * Called more than once on purpose: iOS drops handlers registered before the page's media became "now playing", and again when that session restarts
   * (the first sound, a new song), leaving previous / next greyed out and play / pause handled by the system itself without telling the page.
   * So they are registered at start-up, whenever the silent element starts playing, on every song change, when the app returns to the foreground,
   * whenever the sound card runs again after the system stopped it (another app's video ended while this app was in the background), and with every regular position report.
   * The two seek-by-steps actions are cleared: iOS shows either previous / next or the ±10 s pair, never both.
   */
  registerActions() {
    if (!("mediaSession" in navigator)) return;
    const set = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch {} };
    const key = (name) => diagNote(`audio: key ${name} · ${this.snapshot()}`);
    set("seekbackward", null); set("seekforward", null);
    // we think it is still playing (wantPlaying) but the system stopped it (another app's sound interrupted it): the lock screen shows "play", and pressing it must resume.
    set("play", () => { key("play"); if (!this.wantPlaying()) this.togglePlay(); else this.resume(); });
    // "held" (see hold): the song is already silent, so a pause key means "carry on" (the system may still have drawn the pause icon). On iOS only once the interruption is over: until then
    // it cannot be told from WebKit's own call (see _pauseKey), and missing a press does less harm than taking the sound from another app. "play" always carries on
    set("pause", () => { key("pause"); this._pauseKey(); });
    set("nexttrack", () => { key("next"); this.next(); });
    set("previoustrack", () => { key("previous"); this.prev(); this.resume(); });
    set("seekto", (d) => { if (d && d.seekTime != null) this.seek(d.seekTime); });
  }
  /**
   * "pause" from the system. On iOS it is not always a key: WebKit also calls this handler when another app's sound interrupts the page (WebKit bug 305592). Taken for a key,
   * the song would count as paused by the user and never carry on; while held, it would take the sound back from the other app.
   * The two are told apart by the silent element: after a key it still plays, an interruption has already stopped it. If it stands still, a moment later the sound card says which it was
   */
  _pauseKey() {
    const act = () => { if (this.held) this.resume(); else if (this.wantPlaying()) this.togglePlay(); };
    if (!isIos()) { act(); return; }
    const later = new MessageChannel();                           // a task later (a timer could take a second in the background)
    later.port1.onmessage = () => {
      later.port1.close();
      if (this.silentEl && !this.silentEl.paused) { act(); return; }
      setTimeout(() => {
        const ctx = this.player.ctx, session = navigator.audioSession;
        if (!((ctx && ctx.state === "interrupted") || (session && session.state === "interrupted"))) { act(); return; }
        diagNote(`audio: that was an interruption, not a key · ${this.snapshot()}`);
        this.hold(ctx);
      }, 200);
    };
    later.port2.postMessage(0);
  }
  /**
   * Make the silent element the page's most recently started sound again, so the system sends its keys to the handlers above.
   * WebKit sends lock-screen keys to whichever of the page's sounds started last. For the silent element it calls the handlers; for the sound card it
   * handles play / pause itself (suspends / resumes it without telling the page) and drops previous / next. After another app's sound ends, the sound card
   * resumes after the silent element and takes the keys. Seen on a real device: after a video in another app, play / pause on the lock screen
   * only suspended the sound card and previous / next did nothing. Stopping and starting the silent element puts it last again.
   */
  keysToSilent() {
    const el = this.silentEl;
    if (!el || !this.wantPlaying()) return;
    try { if (!el.paused) el.pause(); el.play().catch(() => {}); } catch { /* the element cannot play now */ }
  }
  /**
   * Another app's sound stopped the sound card while this app is in the background, and the song is silent though it "wants" to play.
   * The system does not say when the other sound ends (seen on a real device: after a long video in another app the sound card stays stopped),
   * so the lock screen must show "play" for the user to carry on: say "paused" and stop the silent element (while it plays, the system draws "pause"
   * and the first press seems to do nothing). Everything else still counts as playing; resume() or the sound card running again ends it.
   */
  hold(ctx) {
    if (!document.hidden || !this.wantPlaying() || ctx !== this.player.ctx || ctx.state === "closed" || ctx.state === "running") return;
    this.held = true;
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
    if (this.silentEl && !this.silentEl.paused) this.silentEl.pause();
  }
  /** the sound card stopped within moments of the app being left: the session may only be allowed to sound in the foreground (see renewSession in player.js), it is declared again on return */
  _lost(ctx) {
    if (document.hidden && this.wantPlaying() && ctx === this.player.ctx && ctx.state !== "closed" && performance.now() - this.leftAt < 4000) this.lostOnLeaving = true;
  }
  /** events from the system: keys, interruption ended, back in the foreground */
  _listen() {
    // a key was pressed on the system controls (Android: notification, lock screen, headphones, relayed by the native side)
    window.addEventListener("prostretchmedia", (e) => {
      diagNote(`audio: key ${e.action} · ${this.snapshot()}`);
      if (e.action === "play") { if (!this.wantPlaying()) this.togglePlay(); else this.resume(); }
      else if (e.action === "pause") { if (this.wantPlaying()) this.togglePlay(); }
      else if (e.action === "next") this.next();
      else if (e.action === "prev") this.prev();
      else if (e.action === "seek" && e.position >= 0) this.seek(e.position);
    });
    document.addEventListener("visibilitychange", () => { if (!document.hidden && this.lostOnLeaving) { this.lostOnLeaving = false; diagNote("audio: the song stopped as the app was left, declaring playback again"); this.player.renewSession(); } if (!document.hidden && this.player.ctx) { diagNote(`audio: in front · ${this.snapshot()}`); report = 5; } if (!document.hidden) { this.registerActions(); this.resume(); } });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) return;
      this.leftAt = performance.now();
      const ctx = this.player.ctx;
      if (ctx && ctx.state === "interrupted") { clearTimeout(this.resumeTimer); this._lost(ctx); this.hold(ctx); }       // interrupted while the app was still in front (hold only acts in the background). Not when "suspended": that one may be starting.
      // Attempts to resume that began in the foreground end here: in the background they would take the sound from the other app
    });
    window.addEventListener("pageshow", () => this.resume());
    window.addEventListener("click", () => this.keepSilent(true), true);
    // Safety net: we are still "playing", the app is in front of the user, but the sound card is stopped by the system (interrupted / suspended); try to reconnect once a second.
    // This happens on real devices: after a song change the sound card stays interrupted and the song is silent until the progress bar is dragged (seeking also triggers a resume).
    // only while visible: being stopped in the background usually means another app is making sound, so do not grab it then.
    // Only the two lightest steps (tell the sound card to continue, replay the silent element if it stopped), no realigning; after five failed attempts in a row switch to every five seconds so the UI is not held up for nothing.
    // If that does not bring it back: after 2 s suspend it, wait 200 ms, then resume (the workaround reported for WebKit bugs 281566 and 263627: resume() alone may never settle, and
    // suspend() itself may reject while interrupted, so the resume does not wait for it), after 4 s open a new one (revive, see reviveAudio in playback.js);
    // at most twice per outage, since during a call in the foreground nothing can bring sound back.
    // The same steps when the sound card says "running" but its clock stands still (WebKit bugs 263627, 240646, 243727: running and silent after the background or a call).
    let reviveFails = 0, reviveSkip = 0, rebuilt = 0, watched = null, clockCtx = null, clockAt = 0, clockT = 0, still = 0, report = 0, lastPos = -1, stuck = 0, stuckRevives = 0;
    // While it should be playing in front of the user but the song's position has not moved for 3 s, a new one is opened too, at most twice until it moves again.
    // Nothing here acts in the background: there another app is making sound, and taking the sound card back fights with it.
    let tick = performance.now();
    setInterval(() => {
      const player = this.player, ctx = player.ctx;
      // this timer runs once a second; a long gap means the system had suspended the page (its keys and events waited until now)
      const gap = performance.now() - tick; tick = performance.now();
      if (gap > 5000) diagNote(`audio: the page was asleep for ${Math.round(gap / 1000)} s · ${this.snapshot()}`);
      if (ctx && ctx !== watched) { watched = ctx; ctx.addEventListener("statechange", () => { diagNote(`audio: sound card ${ctx.state}${document.hidden ? " (in the background)" : ""}`); if (ctx.state === "running") { this.held = false; this.registerActions(); this.keysToSilent(); } else { if (document.hidden && ctx.state === "interrupted") clearTimeout(this.resumeTimer); this._lost(ctx); this.hold(ctx); } }); stuck = 0; }
      const now = performance.now(), running = !!ctx && ctx.state === "running";
      if (running) this.held = false;                             // it runs again, also when the change itself was missed (a sound card opened since the last look)
      this.keepSilent();
      if (report > 0 && !document.hidden && ctx) { report--; diagNote(`audio: ${this.snapshot()}`); }
      // should be playing, in front, the sound card runs, the song is loaded and not waiting for a seek, and still the position stands: the path from the engine to the sound card is dead
      if (running && !document.hidden && this.wantPlaying() && player.playing && player.length && !player.waitingForSeek && player.position === lastPos && player.position < player.duration - 1) {
        if (++stuck === 3 && this.revive && stuckRevives < 2) { stuckRevives++; diagNote(`audio: position stands still · ${this.snapshot()}`); if (this.revive("no progress for 3 s")) return; }
      } else if (player.position !== lastPos) { stuck = 0; if (player.playing) stuckRevives = 0; }
      lastPos = player.position;
      if (ctx !== clockCtx || !running || document.hidden) { clockCtx = ctx; clockAt = now; clockT = ctx ? ctx.currentTime : 0; still = 0; }
      else if (now - clockAt > 800) { still = ctx.currentTime - clockT < 0.05 ? still + 1 : 0; clockAt = now; clockT = ctx.currentTime; }
      if (still === 2 && !this.stalled) diagNote("audio: sound card says running but its clock stands still");
      this.stalled = still >= 2;
      if (running && !still) rebuilt = 0;
      if (!ctx || !this.wantPlaying() || document.hidden || (running && !still) || ctx.state === "closed") { reviveFails = 0; return; }
      if (reviveFails >= 5 && ++reviveSkip % 5) return;
      reviveFails++;
      if (reviveFails === 4 && rebuilt < 2 && this.revive && this.revive(`${still ? "running but silent" : ctx.state} for 4 s`)) { rebuilt++; reviveFails = 0; return; }
      if (reviveFails === 2) { try { ctx.suspend().catch(() => {}); } catch { /* cannot suspend in this state */ } setTimeout(() => { if (this.player.ctx === ctx && this.wantPlaying() && !document.hidden) ctx.resume().catch(() => {}); }, 200); }
      else ctx.resume().catch(() => {});
      if (this.silentEl && this.silentEl.paused) this.silentEl.play().catch(() => {});
      if (!player.playing && player.length) { player.play(); this.resync(); }
    }, 1000);
    // What the app (iOS) tells the web page: resume = the interruption ended, carry on; pause = headphones unplugged / Bluetooth disconnected, stop as the system convention expects (otherwise it would play from the speaker);
    // session = the system restarted its audio service, which forgets every app's audio session: declare it again
    window.addEventListener("prostretchaudio", (e) => {
      diagNote(`audio: app says ${e.kind} · ${this.snapshot()}`);
      if (e.kind === "resume") this.resume();
      else if (e.kind === "session") this.player.renewSession();
      else if (e.kind === "pause" && this.wantPlaying()) this.togglePlay();
    });
    this.registerActions();
  }
}
