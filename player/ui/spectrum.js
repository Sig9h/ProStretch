// spectrum.js — the playback area's wave animation (flowing / scrolling) and what drives it.
// Other classes are reached as this.xxx (see part.js); start-up work goes in boot…, called in order by app.js.
import { AuroraWave, rmsOf, bassRmsOf, SAMPLE_HZ } from "../widgets/aurora.js";
import { ScrollWave } from "../widgets/scope.js";
import { GlowWave } from "../widgets/glow.js";
import { $ } from "./dom.js";
import { effectiveBpm, normalizeGain, waveDrive, beatPhase, waveStyleOf } from "../core.js";
import { Part } from "./part.js";

// After pausing the picture barely moves (the flow style shrinks to a slowly flowing thin line drawn at only 12 fps anyway; the scroll style stays put):
// then it no longer wakes every frame (120 times a second on a 120 Hz screen) but 12 times a second; it goes back to every frame as soon as playback starts or a seek happens
const IDLE_FRAME_MS = 1000 / 12;
// The flowing wave draws nothing during the first 0.7 s of loading a song: the GPU is busy swapping the background and cover and recomputing all the glass, and every frame of the glowing wave makes the main thread wait for the GPU
// (in WebKit, WebGL is handed to the GPU process synchronously); stalls of 170–410 ms in a row after song changes were measured, all in that wait.
// There is no sound to draw during that half second anyway (the new song has not started). Its canvas fades out meanwhile (.quiet in layout.css), so the old song's last frame does not stand frozen on screen.
// The scrolling waveform (a 2D canvas, no WebGL) keeps drawing: it starts empty and the new song's bars come in from the right.
const LOAD_QUIET_MS = 700;

export class Spectrum extends Part {
  #glow;
  #aurora;
  #scope;
  specTimer = 0;                  // the next wake-up of the spectrum area's slow idle mode (see drawSpectrum)
  freq = null;
  timeData = null;
  scopeBeat = null;
  // The spectrum is only read when the wave samples (SAMPLE_HZ times a second, not every frame: every read makes the analyser do a 2048-point FFT);
  // the volume (RMS) at most 60 times a second. The analyser's own smoothing "mixes in some of the previous read" on each read, so with fewer reads it must be turned off
  // to see the right thing at the sampling moment (reading every frame, 0.35 would be mixed in every 8–16 ms and long gone by sampling time)
  freqAt = -Infinity;
  rmsAt = -Infinity;
  // how tall the BPM text above the spectrum area is (the wave keeps clear of it): updated only when it changes, offsetHeight is not read every frame (each read may force the browser to re-lay out)
  badgeH = 0;
  auroraInput = { rms: 0, freq: null, sampleRate: 48000, bpm: 0, beat: null };
  // The splash (the small script at the top of index.html has already hidden the UI: <html class="splashing">). Three stages:
  //   still: the wave in its usual place (up top), the still thin line of the paused state; the name "ProStretch" in the middle of the screen (0.35 s)
  //   surge: the wave is fed fake sound, loudness rising from −46 dB to −9 dB, a 128 BPM beat with a bass hit each beat, the three bands each rising and falling, growing ever stronger (1.5 s)
  //   out: the UI comes in with an animation (.splash-out in styles/splash.css) and the name in the middle fades; the fake sound plays 0.25 s more and stops, and the wave falls back to the still thin line by itself
  // The "out" stage waits until the page is ready (the last start-up step in app.js is splashReady()). Without WebGL (no flowing wave) or with the system's "Reduce Motion" on, the first two stages are skipped
  #splash = null;

  // readable but not writable by other pieces (changes only through this class's methods)
  get glow() { return this.#glow; }
  get aurora() { return this.#aurora; }
  get scope() { return this.#scope; }
  /** the style being drawn (settings may say "auto": decided by the screen size, see core.js) */
  waveStyle() { return waveStyleOf(this.settings, screen.width, screen.height); }
  boot() {
    // blue, pink and teal undulating contours added together (white where they overlap); moving only left to right at a speed following the BPM; a white highlight in the middle on accents; see aurora.js
    this.#aurora = new AuroraWave($("spec"), $("specGlow"));
    this.#scope = new ScrollWave($("spec"), $("specGlow"));     // the other style: a scrolling waveform of the sound being played (chosen in settings)
    // the metronome waits for the scrolling waveform to draw its first dot before clicking (see metronome.js): only when the scrolling waveform is really visible (not for the flow style, in the background, or with the waveform collapsed)
    this.#scope.onmark = () => this.metro.release();
    this.metro.waitMark = () => this.waveStyle() === "scroll" && !document.hidden && $("spec").offsetWidth >= 40 && $("spec").offsetHeight >= 20;
    // the "flow" style is drawn with WebGL (glow.js: a glowing wave with rainbow dispersion edges); the 2D version above is only used when WebGL cannot start
    this.#glow = new GlowWave($("specGl"));
    new ResizeObserver(() => { this.badgeH = $("bpmBadge").offsetHeight; }).observe($("bpmBadge"));
    if (document.documentElement.classList.contains("splashing")) {
      window.__splashTaken = true;
      const root = document.documentElement;
      const CALM = 350, RISE = 1500, TAIL = 250, t0 = performance.now();
      const N = 1024, SR = 48000, fake = { rms: 0, bass: 0, freq: new Uint8Array(N), sampleRate: SR, bpm: 128, drive: 1, loudRef: null, beat: 0, beatIndex: 0, accent: false };
      let ready = false, outAt = 0, finished = false;
      const finish = () => { if (finished) return; finished = true; this.#splash = null; root.classList.remove("splashing", "splash-out"); const w = $("splashWord"); if (w) w.remove(); this.wakeSpectrum(); };
      const leave = () => {
        if (outAt) return;
        outAt = performance.now();
        root.classList.add("splash-out"); root.classList.remove("splashing");
        setTimeout(finish, 1300);
      };
      const band = (lo, hi, v) => { const a = Math.max(1, Math.floor(lo / (SR / 2) * N)), b = Math.min(N, Math.ceil(hi / (SR / 2) * N)); fake.freq.fill(Math.max(0, Math.min(255, Math.round(v * 255))), a, b); };
      if (!this.#glow.ok || matchMedia("(prefers-reduced-motion: reduce)").matches) { this.#splash = { input: () => null, ready: leave }; }
      else this.#splash = {
        ready() { ready = true; },
        input(ts) {
          const now = performance.now(), t = now - t0;
          if (!outAt && ready && t >= CALM + RISE) leave();
          if (!outAt && t > 5000) leave();                                       // never got ready: stop waiting
          if (t < CALM || (outAt && now - outAt > TAIL)) return null;
          const k = Math.min(1, (t - CALM) / RISE), e = k * k * (3 - 2 * k);     // 0 → 1, eased at both ends
          const beats = (t - CALM) / 1000 * (fake.bpm / 60), bi = Math.floor(beats), ph = beats - bi, hit = Math.exp(-ph * 5);
          fake.beat = ph; fake.beatIndex = bi; fake.accent = bi % 4 === 0;
          fake.drive = 0.6 + 0.8 * e;
          fake.rms = Math.pow(10, (-46 + 37 * e + 5 * hit * e) / 20);
          fake.bass = Math.pow(10, (-50 + 36 * e + 12 * hit) / 20);
          const s = t / 1000;
          band(30, 250, e * (0.45 + 0.55 * hit));
          band(250, 2500, e * (0.5 + 0.35 * Math.sin(s * 5.1) + 0.15 * Math.sin(s * 13.7)));
          band(2500, 14000, e * (0.45 + 0.3 * Math.sin(s * 8.3 + 1) + 0.25 * Math.sin(s * 21.1)));
          return fake;
        },
      };
    }
    requestAnimationFrame(this.drawSpectrum);
  }
  showWaveLayers() {
    const gl = (this.waveStyle() !== "scroll" || !!this.#splash) && this.#glow.ok;      // during the splash it is always the flowing wave, whichever style is chosen
    for (const [id, hide] of [["specGl", !gl], ["spec", gl], ["specGlow", gl]]) { const el = $(id); if (el.hidden !== hide) el.hidden = hide; }   // called every frame: untouched if unchanged (touching means a style recalculation)
  }
  drawSpectrum(ts) {
    let idle = false;
    const loadAt = this.loader.loadAt;
    const quiet = !!loadAt && performance.now() - loadAt < LOAD_QUIET_MS && (this.waveStyle() !== "scroll" || !!this.#splash) && this.#glow.ok;
    if (quiet !== this.quietShown && !this.#splash) { this.quietShown = quiet; $("specGl").classList.toggle("quiet", quiet); }
    if (quiet) { requestAnimationFrame(this.drawSpectrum); return; }
    try { idle = this.spectrumFrame(ts); }
    finally {
      if (idle) this.specTimer = setTimeout(() => { this.specTimer = 0; requestAnimationFrame(this.drawSpectrum); }, IDLE_FRAME_MS);
      else requestAnimationFrame(this.drawSpectrum);
    }
  }
  /** back from slow idle to drawing every frame (does nothing if already drawing every frame) */
  wakeSpectrum() {
    if (!this.specTimer) return;
    clearTimeout(this.specTimer); this.specTimer = 0;
    requestAnimationFrame(this.drawSpectrum);
  }
  /** draw a frame; returns true = nothing is moving now, so the next frame can come later */
  spectrumFrame(ts) {
    if (document.hidden) return false;
    // With the detail view open this area is display: none, and drawing is invisible; running the WebGL shader every frame anyway (plus reading the spectrum)
    // on top of the detail view's own scrolling waveform would mean two animations at once (a noticeable cost on Android). So it stops and idles at the slow pace; wakeSpectrum wakes it when the detail view closes
    if (!this.#splash && document.body.classList.contains("detail-mode")) return true;
    const a = this.player.analyser;
    this.showWaveLayers();
    if (this.#splash) { this.#glow.frame(ts / 1000, this.#splash.input(ts), { top: this.badgeH + 4 }); return false; }      // splash: the wave follows the splash (fake sound, ever louder), not the player
    if (this.waveStyle() === "scroll") {
      // metronome on: a dot under the scrolling waveform on every beat
      if (this.settings.metro && this.player.playing && this.metro.grid) {
        const at = beatPhase(this.metro.grid, this.metro.position(), this.metro.offset);
        if (at && at.beat !== this.scopeBeat) {
          // only dotted "just after crossing a beat"; the moment playback starts / a seek ends does not count (it is not on a beat, so the dot would be misplaced)
          if (this.scopeBeat !== null && at.beat === this.scopeBeat + 1) {
            const g = this.metro.grid, per = g.beatsPerBar || 4;
            this.#scope.mark(g.barOffset != null && ((((at.beat - g.barOffset) % per) + per) % per) === 0);
          }
          this.scopeBeat = at.beat;
        }
      } else this.scopeBeat = null;
      const moving = !!(this.player.scope && this.player.playing);
      this.#scope.frame(this.player.scope, this.player.ctx ? this.player.ctx.currentTime : 0, moving, { top: this.badgeH + 4 });
      return !moving && !(this.#scope.slide > 0);
    }
    let input = null;                                   // paused / no song: null → shrink to a thin line
    if (a && this.player.playing) {
      if (!this.freq || this.freq.length !== a.frequencyBinCount) this.freq = new Uint8Array(a.frequencyBinCount);
      if (!this.timeData || this.timeData.length !== a.fftSize) this.timeData = new Float32Array(a.fftSize);
      if (!(ts - this.freqAt < 1000 / SAMPLE_HZ - 2) || ts < this.freqAt) { a.getByteFrequencyData(this.freq); this.freqAt = ts; }
      if (!(ts - this.rmsAt < 1000 / 60 - 2) || ts < this.rmsAt) { a.getFloatTimeDomainData(this.timeData); this.auroraInput.rms = rmsOf(this.timeData); this.auroraInput.bass = bassRmsOf(this.timeData, this.player.sampleRate); this.rmsAt = ts; }
      this.auroraInput.freq = this.freq;
      this.auroraInput.sampleRate = this.player.sampleRate;
      this.auroraInput.bpm = effectiveBpm(this.loader.current, this.settings) || 0;      // the actual BPM after tempo changes: the wave's speed follows it
      this.auroraInput.drive = waveDrive(this.loader.current ? this.loader.current.energy : null);      // how energetic this song is: the character of the motion (quiet ones swell slowly, energetic ones punch; always on)
      // roughly how loud this song's loudest section is (dB, after loudness levelling as the analyser sees it): the song's loudness + 3 dB. The flowing wave uses it to judge whether the current section is quiet
      this.auroraInput.loudRef = this.loader.current && Number.isFinite(this.loader.current.lufs) ? this.loader.current.lufs + 3 + (this.settings.normalize ? 20 * Math.log10(normalizeGain(this.loader.current.lufs)) : 0) : null;
      const at = beatPhase(this.metro.grid, this.metro.position(), this.metro.offset);
      this.auroraInput.beat = at ? at.phase : null;                      // how far into the beat (when the beat position is known): the wave surges and eases with the beat
      this.auroraInput.beatIndex = at ? at.beat : null;
      const g = this.metro.grid, per = g ? g.beatsPerBar || 4 : 4;
      this.auroraInput.accent = !!(at && g && g.barOffset != null && ((((at.beat - g.barOffset) % per) + per) % per) === 0);   // whether it is the first beat of a bar
      input = this.auroraInput;
    }
    if (this.#glow.ok) { this.#glow.frame(ts / 1000, input, { top: this.badgeH + 4 }); return !input && this.#glow.level < 0.02; }
    this.#aurora.frame(ts / 1000, input, { top: this.badgeH + 4 });
    return false;
  }
  /** song changed: the scrolling waveform starts empty */
  resetScope() { this.#scope.reset(); }
  /** song changed: the flowing wave's "sections" start over */
  resetGlow() { this.#glow.resetSection(); }
  /** the splash screen: may finish now (everything inside has been drawn) */
  /** the playback position jumped: the scrolling waveform scrolls quickly left by a stretch, and its beat marks start over */
  seeked() { this.#scope.jump(); this.scopeBeat = null; this.wakeSpectrum(); }
  /** the page is set up: the splash may leave (after at least its own minimum time). Nothing to do when there was no splash */
  splashReady() { if (this.#splash) this.#splash.ready(); }
}

Spectrum.uses = ["loader"];
Spectrum.shares = ["metro","player","settings"];
