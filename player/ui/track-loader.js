// track-loader.js — loading a song: which song is current, whole-song or paged decoding, where the waveform comes from, pre-decoding the next song near the end.
// Other pieces are reached as this.xxx (see part.js).
import { releaseBuffers } from "../core.js";
import { haptic } from "../platform/haptics.js";
import { openChunked, canChunk, PAGE } from "../audio/chunked.js";
import { openNativePcm, canNativePcm } from "../audio/native-pcm.js";
import { t as tr } from "../platform/i18n.js";
import * as diag from "../platform/diag.js";
import { $ } from "./dom.js";
import { withVocalsWhole, withVocalsPaged } from "../stems/stem-play.js";
import { engineParams, computePeaks, PeakStream, detailBins } from "../core.js";
import { PRIORITY_AHEAD } from "./app-const.js";
import { Part } from "./part.js";

const PREFETCH_AFTER = 4;           // pre-decode the next song only after at least this many seconds of the current one (so it does not compete with this song's loading)
// pre-decode the next song when this many seconds remain (actual playing time at the current tempo), so a song change does not wait.
// Not early: a decoded song takes a lot of memory (about 23 MB a minute at 48 kHz stereo, double at 96 kHz), and decoding early keeps a whole extra song in memory for longer
const PREFETCH_LEAD = 30;
// very long MP3s start with the beginning: only for files over 24 MB, taking the first 6 MB (about two and a half minutes at 320 kbps)
const QUICK_MIN = 24 << 20;
const QUICK_BYTES = 6 << 20;

export class TrackLoader extends Part {
  #current = null;                 // the song playing / loading
  loadToken = 0;                  // incremented on every song change; async results that are no longer the latest are discarded
  pagedNow = null;                // the decoding source of the song being played by page (closed on song change)
  #prefetch = null;                // { track, promise }: the pre-decoded next song
  #loadAt = 0;                     // when the load of the current song started (performance.now(); 0 = none yet)
  #profLog = null;                 // the debug panel's list of slow song-change steps (null = not recording, see prof)
  prefetchTimer = 0;
  prefetchReady = false;          // this song has played PREFETCH_AFTER seconds (pre-decoding the next can start)
  peakRun = 0;

  // readable but not writable by other pieces (changes only through this class's methods)
  get current() { return this.#current; }
  get prefetch() { return this.#prefetch; }
  /** when the load of the current song started (the wave animation stays quiet just after it; the debug panel dates stalls from it) */
  get loadAt() { return this.#loadAt; }
  boot() {
    this.player.onprogress = (sec, at, timing) => { this.nowBar.updateTime(sec); this.metro.progress(sec, at, timing); this.maybePrefetch(sec); this.playback.loopGuard(sec); if (this.#current && this.#current.fresh && this.player.playing) this.trackList.songPlayed(this.#current); };
  }
  /** the debug panel opened / closed (debug.js): log = the list prof records into, null = stop recording */
  profile(log) { this.#profLog = log; }
  /** with the debug panel open: record which steps of a song change took 12 ms or more on the main thread (see profile). Otherwise a direct call */
  prof(name, fn) {
    const log = this.#profLog;
    if (!log) return fn();
    const t = performance.now();
    try { return fn(); } finally { const d = performance.now() - t; if (d > 12) { log.push(`${name} ${Math.round(d)}`); if (log.length > 8) log.shift(); } }
  }
  /** play this song. autoplay = false: load without playing */
  async playTrack(track, { autoplay = true, dir = null } = {}) {
    if (!track) return;
    // the token is taken before the first wait: of two songs tapped while the sound card is still opening, the later tap wins, and cancelLoad can call this one off
    const token = ++this.loadToken;
    if (this.playback.audioHeld()) { this.player.destroy(); this.player.renewSession(); }      // the system still holds the sound card (see reviveAudio in playback.js): this song starts on a new one
    await this.player.init();
    if (token !== this.loadToken) return;
    this.#loadAt = performance.now();
    try { if (track !== this.#current) this.prof("glow.reset", () => this.spectrum.resetGlow()); } catch { /* the wave could not be reset (its drawing context is gone): the song still loads */ }
    // which way to change: next = 1 (old slides out left, new in from the right), previous = -1; for a song tapped in the list, by whether it is before or after the current one
    if (dir == null) dir = this.#current && this.#current !== track ? (this.queue.order.indexOf(track.id) >= this.queue.order.indexOf(this.#current.id) ? 1 : -1) : 0;
    this.nowBar.slideFrom(dir);
    this.#current = track;
    this.playback.intend(autoplay);
    this.player.pause();
    if (!(this.#prefetch && this.#prefetch.track === track)) this.player.unload();      // the new song needs decoding now: release the old one from memory first (see unload in player.js)
    clearTimeout(this.prefetchTimer);
    this.prefetchReady = false;
    this.prof("showNow", () => this.nowBar.showNow(track));
    this.prof("highlight", () => this.trackList.highlightCurrent());
    this.prof("scope.reset", () => this.spectrum.resetScope());        // scrolling waveform: clear what the previous song scrolled past and start empty
    this.nowBar.waveLoading(false);
    this.nowBar.wavePeaks(track.peaks || null);              // a song not decoded yet: show a row of placeholders first (a light sweeping left to right), drawn properly once decoded
    this.nowBar.waveLoading(!track.peaks);
    this.nowBar.waveProgress(0);
    this.prof("metro", () => { this.metro.setGrid(this.beats.gridOf(track), this.beats.offsetOf(track) / 1000); this.beatPanel.renderMetro(); });
    this.detailView.detailTrack(track);
    this.prof("prioritize", () => this.lib.prioritize(this.queue.upcoming(PRIORITY_AHEAD + 1)));
    this.prof("status", () => this.nowBar.setStatus("Loading…"));
    let channels, rest = null, expected = 0, paged = null;
    // the decoded data (one or two hundred MB for a song of a few minutes) is freed as soon as it is done with, also when the song changes midway (see releaseBuffers in core.js):
    // every exit below taken because a newer load has started goes through here, which also frees the whole-song decode still running in the background
    const stale = () => {
      if (token === this.loadToken) return false;
      if (channels) releaseBuffers(channels);
      if (rest) rest.then(releaseBuffers, () => {});
      return true;
    };
    try {
      const pf = this.#prefetch; this.#prefetch = null;
      if (pf && pf.track === track) channels = await pf.promise;
      else if (pf) pf.promise.then(releaseBuffers);              // the pre-decoded song is not this one: no longer useful, free the memory right away
      // very long MP3s (over 40 MB, hour-long mixes): not decoded whole but played by page (see chunked.js); memory holds only the pages around the playhead, so phones can play them
      // in the app (iOS): every song is decoded in sections with the system decoder (see native-pcm.js); memory holds only the pages around the playhead, and playback starts once the first page is decoded
      if (!channels && canNativePcm(track.file)) paged = await openNativePcm(track.file, this.player.sampleRate, PAGE).catch(() => null);
      if (!channels && !paged && canChunk(track.file)) paged = await openChunked(track.file, this.player.sampleRate).catch(() => null);
      if (stale()) { if (paged) paged.close(); return; }
      if (paged) { diag.note(`load: paged, ${Math.round(paged.duration || 0)} s`); if (this.pagedNow && this.pagedNow !== paged) this.pagedNow.close(); this.pagedNow = paged; await this.playPaged(track, paged, token); return; }
      diag.note(`load: decode whole file of ${Math.round(((track.file && track.file.size) || 0) / 1048576)} MB${channels ? " (decoded in advance)" : ""}`);
      if (this.pagedNow) { this.pagedNow.close(); this.pagedNow = null; }          // this song is not paged: close the previous song's decoding source (the native side holds the file and decoder open)
      if (!channels && this.quickStart(track.file)) {
        // Very long MP3s (an hour-long mix): decoding whole takes several seconds (150 MB → 6.7 s, 1.4 GB of data). Decode a short opening stretch first (0.2 s) and start playing,
        // keep decoding the whole song in the background and swap it in seamlessly when done (the separately decoded start of an MP3 matches the whole song's start sample for sample)
        rest = this.player.decode(track.file);
        rest.catch(() => {});
        const head = await this.player.decode(track.file.slice(0, QUICK_BYTES));
        channels = head;
        expected = Math.round(head[0].length * (await this.estimateDuration(track.file, head[0].length / this.player.sampleRate)) / (head[0].length / this.player.sampleRate));
      }
      if (!channels) channels = await this.player.decode(track.file);
    } catch (err) {
      if (stale()) return;
      this.#prefetch = null;
      this.nowBar.setStatus(`Unable to play: ${track.title}`, true);
      haptic("error");
      this.nowBar.waveLoading(false);
      track.unplayable = true;
      this.trackList.renderRow(track);
      this.trackList.songPlayed(track);                        // it was tried: no longer marked as new
      setTimeout(() => { if (token === this.loadToken) this.playback.playNext(); }, 1200);
      return;
    }
    if (stale()) return;
    // sync on and this song's BPM not measured yet: measure first (using the data just decoded), then play, so the tempo does not suddenly change halfway
    if (this.settings.sync && track.status !== "done" && track.status !== "failed") {
      this.nowBar.setStatus("Measuring BPM…");
      if (rest) {
        // very long mixes: measuring the whole takes a long time (over ten seconds for an hour), so measure roughly on the just-decoded start first (not cached), and switch to the proper result once the whole is measured
        try { this.#useQuick(track, await this.lib.quickAnalyze(channels, this.player.sampleRate)); } catch { /* cannot be measured: play as usual, sync once measured */ }
      } else await this.lib.ensureAnalyzed(track, channels, this.player.sampleRate);
      if (stale()) return;
    }
    if (!rest && !track.peaks) track.peaks = computePeaks(channels);       // the waveform progress bar (after loading the data goes to the playback thread, so compute it first)
    if (!rest && !track.detail) track.detail = computePeaks(channels, detailBins(channels[0].length / this.player.sampleRate).bins);      // the detail view's fine waveform (about 50 bins per second)
    if (track.detail) this.detailView.showPeaks(track.detail);
    this.detailView.showDuration(channels[0].length / this.player.sampleRate);
    // only the start is decoded: draw the start's waveform first (the rest stays placeholder), the full one once the whole song is ready
    if (track.peaks) this.nowBar.wavePeaks(track.peaks);
    else if (rest && expected > 0) { const ps = new PeakStream(expected / this.player.sampleRate).add(0, channels[0], channels[1], this.player.sampleRate); this.nowBar.wavePeaks(ps.peaks(), ps.ready); }
    // advanced formant: this song is separated and has a vocal stem → hand 4 channels (rest + vocals) to the playback thread, with the formant only on the vocals
    if (!rest) {
      const voc = await this.sheets.vocalsFor(track);
      if (stale()) return;
      if (voc) { const four = await withVocalsWhole(channels, voc).catch(() => null); if (four) { releaseBuffers(channels); channels = four; } if (stale()) return; }
    }
    const loaded = await this.player.load(channels, { partial: !!rest, expected });
    releaseBuffers(channels);                                              // already packed to 16 bits and handed to the playback thread
    if (rest) rest.then((full) => {
      if (token !== this.loadToken) { releaseBuffers(full); return; }
      if (!track.peaks) track.peaks = computePeaks(full);
      this.nowBar.wavePeaks(track.peaks);
      if (!track.detail) track.detail = computePeaks(full, detailBins(full[0].length / this.player.sampleRate).bins);
      this.detailView.showDuration(full[0].length / this.player.sampleRate); this.detailView.showPeaks(track.detail);
      this.player.extend(full).then(() => releaseBuffers(full), () => {});
    }, () => { if (token === this.loadToken) { this.nowBar.waveLoading(false); if (loaded) this.player.endPartial(); } });
    if (!loaded || token !== this.loadToken) return;                           // the song changed while packing to 16 bits
    this.#started(track, token);
  }
  /** the song is in the playback thread (loaded whole or by page): parameters, the status line, play if wanted, the system and screen readers are told, and the pre-decode of the next song is armed */
  #started(track, token) {
    this.prof("applyParams", () => this.playback.applyParams());
    this.playback.applyGain();
    const none = this.settings.sync && this.beats.noBpm(track);                // sync is on and this song has no BPM to sync by
    this.nowBar.setStatus(none ? "BPM not detected" : "", none);
    if (this.playback.wantPlaying) this.player.play();
    this.prof("playIcon", () => this.nowBar.updatePlayIcon());
    this.prof("mediaSession", () => this.playback.updateMediaSession(track));
    diag.note(`play, song length ${Math.round(track.duration || 0)} s`);
    this.popups.announce(`${tr("Now Playing")}: ${track.title}${track.artist ? `, ${track.artist}` : ""}`);       // screen readers: also know what is playing after an automatic change to the next song
    this.prefetchTimer = setTimeout(() => { if (token === this.loadToken) { this.prefetchReady = true; this.maybePrefetch(this.player.position); } }, PREFETCH_AFTER * 1000);
  }
  /** a rough measurement of the start (quickAnalyze) stands in until the whole song is measured: written onto the song unless the proper result has arrived meanwhile */
  #useQuick(track, r) {
    if (!r || !r.bpm || track.status === "done") return;
    Object.assign(track, { detectedBpm: r.bpm, anchor: r.anchor, beatsPerBar: r.beatsPerBar || 4, barOffset: r.barOffset ?? null });
    this.beats.fixBpm(track);
  }
  /** played by page (very long MP3s): measure BPM on the first two minutes, compute the progress waveform page by page in the background */
  async playPaged(track, src, token) {
    if (this.settings.sync && track.status !== "done" && track.status !== "failed") {
      this.nowBar.setStatus("Measuring BPM…");
      try {
        const head = await src.read(0, Math.min(120, src.duration));
        this.#useQuick(track, await this.lib.quickAnalyze(head.channels, head.sampleRate));
      } catch { /* cannot be measured: play as usual */ }
      if (token !== this.loadToken) return;
    }
    track.duration = src.duration;
    this.nowBar.wavePeaks(track.peaks || null);
    this.detailView.showDuration(src.duration); this.detailView.showPeaks(track.detail || null);
    // decode the first page before starting (native decoding takes only a dozen or so ms): otherwise the playback thread's first ms would wait for this page and leave a gap
    if (src.native) { await src.getPage(0).catch(() => {}); if (token !== this.loadToken) return; }
    { const voc = await this.sheets.vocalsFor(track); if (token !== this.loadToken) return; this.player.loadPaged(voc ? withVocalsPaged(src, voc, PAGE) : src, PAGE); }
    this.#started(track, token);
    if (!track.peaks || !track.detail) this.pagedPeaks(track, src);
  }
  /** The progress waveform: read the whole song section by section to compute loudness (each section dropped after reading, taking no memory), drawing as far as it has read. Stops when the song changes or it starts over */
  async pagedPeaks(track, src) {
    // read only once: compute at the detail view's fine bin count (about 50 per second); the progress bar's 1024 bins are merged from it, every k into one
    const { bins: BINS, k } = detailBins(src.duration);
    const run = ++this.peakRun, ps = new PeakStream(src.duration, BINS), STEP = 30;
    const mine = () => run === this.peakRun && this.#current === track;
    const show = (done) => {
      const coarse = ps.coarse(k), fine = ps.peaks();
      if (done) { track.peaks = coarse; track.detail = fine; }
      this.nowBar.wavePeaks(coarse, done ? 1 : ps.ready); this.detailView.showPeaks(fine, done ? 1 : ps.ready);
    };
    if (src.hasPeaks) {
      // in the app: loudness is computed natively, each request as long as 64 progress-bar bins (about 26 s for a 7-minute song), returning only a few hundred to two thousand numbers
      const STEPB = 64 * k;
      for (let b = 0; b < BINS; b += STEPB) {
        if (!mine()) return;
        let rms; try { rms = await src.peaks(BINS, b, Math.min(STEPB, BINS - b)); } catch { if (mine()) this.nowBar.waveLoading(false); return; }
        if (!mine()) return;
        ps.addRms(b, rms);
        if (ps.ready < 1) show(false);
      }
      show(true);
      return;
    }
    for (let t = 0; t < src.duration; t += STEP) {
      await new Promise((r) => setTimeout(r, 20));           // make way: the pages being played decode first
      if (!mine()) return;
      let blk; try { blk = await src.read(t, Math.min(src.duration, t + STEP)); } catch { if (mine()) this.nowBar.waveLoading(false); return; }
      if (!mine()) return;
      ps.add(t, blk.channels[0], blk.channels[1], blk.sampleRate);
      if (ps.ready < 1) show(false);
    }
    show(true);
  }
  quickStart(file) { return file && file.size > QUICK_MIN && /\.mp3$/i.test(file.name); }
  /** the whole length (seconds): let an <audio> read the file header (fast); if it cannot, estimate as "seconds of the start × the file size ratio" */
  estimateDuration(file, headSec) {
    const guess = headSec * (file.size / QUICK_BYTES);
    return new Promise((resolve) => {
      let url = null, done = false;
      const finish = (v) => { if (done) return; done = true; if (url) URL.revokeObjectURL(url); resolve(Number.isFinite(v) && v > headSec ? v : guess); };
      try {
        const a = new Audio(); url = URL.createObjectURL(file); a.preload = "metadata";
        a.onloadedmetadata = () => finish(a.duration); a.onerror = () => finish(guess); a.src = url;
        setTimeout(() => finish(guess), 1500);
      } catch { finish(guess); }
    });
  }
  startPrefetch() {
    const t = this.queue.nextPlayable(1);
    if (!t || t === this.#current || (this.#prefetch && this.#prefetch.track === t)) return;
    if (canNativePcm(t.file) || canChunk(t.file) || this.quickStart(t.file)) return;            // paged songs are not pre-decoded whole (their start is fast anyway)
    const promise = this.player.decode(t.file).catch(() => null);
    this.#prefetch = { track: t, promise };
    // with sync on, the next song must also be measured before switching to it
    if (this.settings.sync) promise.then((ch) => { if (ch && this.#prefetch && this.#prefetch.track === t && t.status !== "done" && t.status !== "failed") this.lib.ensureAnalyzed(t, ch, this.player.sampleRate); });
  }
  /** the pre-decoded song is no longer wanted: free the memory right away */
  dropPrefetch() { const pf = this.#prefetch; this.#prefetch = null; if (pf) pf.promise.then((ch) => ch && releaseBuffers(ch)); }
  clearPrefetch() { this.dropPrefetch(); clearTimeout(this.prefetchTimer); }
  /**
   * pre-decode the next song only near the end (less than PREFETCH_LEAD seconds left); if seeked back, release it and decode again when the time comes.
   * Not while repeating one song: its end leads back to its own start, and every pass would decode the next song only to drop it (tapping "next" then decodes on the spot)
   */
  maybePrefetch(sec) {
    if (!this.prefetchReady || !this.#current || !this.playback.wantPlaying || this.queue.flags().one) return;
    const dur = this.player.duration || this.#current.duration || 0;
    if (!(dur > 0)) return;
    const left = (dur - sec) / (engineParams(this.#current, this.settings).tempo || 1);
    if (left > 2 * PREFETCH_LEAD) { this.dropPrefetch(); return; }
    if (left <= PREFETCH_LEAD) this.startPrefetch();
  }
  /** the waveform being read and computed section by section: stop it */
  cancelPeaks() { this.peakRun++; }
  /** what is loading is discarded, the pre-decoded one released, and there is no "song playing" any more */
  cancelLoad() {
    this.loadToken++; this.#current = null; this.clearPrefetch();
    this.player.unload();
    // the song played by page: its decoding source holds the file and a decoder; close it once the pause fade-out is over (the playback thread may still ask for a page until then)
    const paged = this.pagedNow; this.pagedNow = null;
    if (paged) setTimeout(() => paged.close(), 300);
  }
  /** the play order changed (a different play mode): the pre-decoded song may no longer be next; release it and check again by the new order a second later */
  rearmPrefetch() { this.clearPrefetch(); if (this.#current) this.prefetchTimer = setTimeout(() => { this.prefetchReady = true; this.maybePrefetch(this.player.position); }, 1000); }
}

TrackLoader.uses = ["beatPanel","beats","detailView","nowBar","playback","popups","queue","sheets","spectrum","trackList"];
TrackLoader.shares = ["lib","metro","player","settings"];
