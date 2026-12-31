// exporter.js — export a song (long-press a song in the list): its own tempo, pitch, formant and EQ, pick a section on the waveform, preview, then export as 24-bit WAV.
//
// Opening the song: in the app it is read page by page with the system decoder (native-pcm.js), never whole in memory: preview plays by page, export reads and writes block by block.
// (Decoding it whole on open plus an extra copy would take the web process to 270 MB for a 3-minute song, and previewing a song over 7 minutes could kill the web process on iPhone.)
// On Android the system decoder is always used page by page too (playback decodes short songs whole to start sooner; export does not care about that).
// In the browser, formats that can be cut into frames are decoded chunk by chunk (chunked.js). A file neither path can read is decoded whole: only one copy is kept
// (MemorySource in paged-source.js), and preview takes pages from it without sending the preview player another whole copy; on a device short of memory, songs over 10 minutes
// are kept packed to 16 bits (half the memory). Everything is released as soon as the panel closes.
// Parameters start as what this song would use if played now (tempo, pitch, formant and the EQ bands in use, 5 or 10), and changes never affect what is playing.
// Preview: a separate player (its own sound card and engine thread) plays the selected section with the panel's parameters; the song playing is paused first.
// On the waveform: tap / drag = where the preview plays (it does not stop the preview); drag the handles at both ends = which section to export.
// Export: the selected section is streamed block by block through a processing thread (openWorkerStream → stems/stem-stream.js: the same engine as playback,
//   then compressor, look-ahead limiter and EQ) and written as it comes out into a 24-bit WAV:
//   in the browser a download; in the app handed to the system (iOS: the share sheet, with "Save to Files"; Android: choosing where to save).
import { DARK } from "../platform/theme.js";
import { Player, playRateFor } from "../audio/player.js";
import { BarSlider, EqBands } from "../widgets/slider.js";
import { decodeFile } from "../library/library.js";
import { haptic } from "../platform/haptics.js";
import { t as tr } from "../platform/i18n.js";
import { openWorkerStream } from "../stems/stem-mix.js";
import { openNativePcm, canNativePcm } from "../audio/native-pcm.js";
import { PAGE, openChunked, canChunk } from "../audio/chunked.js";
import { MemorySource } from "../audio/paged-source.js";
import { note as diagNote } from "../platform/diag.js";
import { isNative } from "../platform/native.js";
import { WAV_MAX_BYTES, wavHeader, pcm24 } from "../audio/wav.js";
import { openSave, took } from "../platform/save.js";
import { stereoOf, compConfig, computePeaks, barsFromPeaks, engineParams, eqSpec, fmtTime, EQ_FREQS, EQ_Q, EQ_RANGE, PITCH_RANGE, FORMANT_RANGE, TEMPO_MAX } from "../core.js";
import { $, focusInto, focusBack } from "./dom.js";
const EXPORT_TEMPO_MIN = 0.25;      // export goes down to ×0.25 at most (playback goes to ×0.05, but the exported file would be 20 times the original length)

const MIN_SEC = 0.5;                          // minimum selection length
const BAR_W = 2.5, GAP = 1.5;
const fmtSigned = (v, d = 1) => (Math.abs(v) < 0.005 ? "0" : `${v > 0 ? "+" : ""}${+v.toFixed(d)}`);
const round2 = (x) => Math.round(x * 100) / 100;

/** sample rate used for playback (decoding, preview and export all use it, matching playback; 48 kHz when the sound card is above 48 kHz, see playRateFor in player.js) */
function deviceRate(player) {
  if (player.ctx) return player.sampleRate;
  try { const C = window.AudioContext || window.webkitAudioContext, c = new C(); const r = c.sampleRate; c.close(); return playRateFor(r); } catch { return 48000; }
}

const PACKED_NOTE = "Low device memory: this song will be processed at 16-bit precision";
const PACK_AFTER_SEC = 600;        // songs decoded whole in the browser: longer than this on a low-memory device (lowMemory) are kept packed to 16 bits
/**
 * Whether this device has little memory. A web page cannot ask for more memory, so it has to judge: Chrome reports the device memory tier (8 at most), and below 8 GB counts as low;
 * where it is not reported (Safari, Firefox) guess by whether it is a touch device: phones and tablets count as low, computers do not. ?lowmem=1 / ?lowmem=0 in the URL forces it (for tests)
 */
export function lowMemory() {
  const q = typeof location !== "undefined" && /[?&]lowmem=([01])/.exec(location.search);
  if (q) return q[1] === "1";
  const gb = typeof navigator !== "undefined" ? navigator.deviceMemory : 0;
  if (gb > 0) return gb < 8;
  return typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
}

export class ExportPanel {
  /** player = the main player (borrowing its wasm and sample rate); getSettings() = the current settings; onpreview() = about to preview (pause the main player) */
  constructor({ player, getSettings, onpreview = null, onclose = null }) {
    Object.assign(this, { player, getSettings, onpreview, onclose });
    this.el = $("exportSheet"); this.back = $("exportBack");
    this.track = null; this.src = null; this.length = 0; this.rate = 48000; this.peaks = null;
    this.a = 0; this.b = 1;                    // the selected section (as fractions of the whole song)
    this.cursor = null;                        // where the preview is (fraction of the song; null = from the start of the selection)
    this.pv = null; this.pvLoaded = false; this.token = 0; this.busy = false;
    this.speed = new BarSlider($("exSpeed"), { min: Math.log2(EXPORT_TEMPO_MIN), max: Math.log2(TEMPO_MAX), step: 0, value: 0, def: 0, origin: 0, label: "Speed",
      format: (v) => `×${round2(2 ** v).toFixed(2)}`, oninput: () => this._paramsChanged() });
    this.pitch = new BarSlider($("exPitch"), { min: -PITCH_RANGE, max: PITCH_RANGE, step: 0.5, value: 0, def: 0, origin: 0, label: "Pitch",
      format: (v) => `${fmtSigned(v)}st`, oninput: () => this._paramsChanged() });
    this.formant = new BarSlider($("exFormant"), { min: -FORMANT_RANGE, max: FORMANT_RANGE, step: 0.5, value: 0, def: 0, origin: 0, label: "Formant",
      format: (v) => `${fmtSigned(v)}st`, oninput: () => this._paramsChanged() });
    this._setBands({ full: false, freqs: EQ_FREQS, gains: EQ_FREQS.map(() => 0), q: EQ_Q });
    $("exFormantOn").onchange = () => { this.formant.disabled = !$("exFormantOn").checked; this._paramsChanged(); };
    $("exEqOn").onchange = () => { this.eq.disabled = !$("exEqOn").checked; this._paramsChanged(); };
    $("exCancel").onclick = () => this.close();
    this.back.onclick = () => this.close();
    $("exPreview").onclick = () => this.togglePreview();
    $("exGo").onclick = () => this.run();
    $("exEqReset").onclick = () => { haptic("light"); this.eq.set(this.bands.freqs.map(() => 0)); this._paramsChanged(); };
    $("exReset").onclick = () => this.resetAll();
    this._bindRange();
    new ResizeObserver(() => this._draw()).observe($("exRange"));
    DARK.addEventListener("change", () => this._draw());
  }
  get isOpen() { return this.el.classList.contains("open"); }

  async open(track) {
    if (this.busy) return;
    const token = ++this.token, s = this.getSettings(), p = engineParams(track, s);
    this.track = track; this._drop(); this.peaks = track.peaks || null; this.a = 0; this.b = 1; this.cursor = null; this.pvLoaded = false;
    $("exTitle").textContent = track.title;
    $("exThumb").style.backgroundImage = track.thumb ? `url("${track.thumb}")` : "";
    // exactly what is playing: values between two steps of a bar (a tempo from BPM sync, a typed pitch) are kept as they are
    this.speed.set(Math.log2(p.tempo), false, false);
    this.pitch.set(p.pitchSemitones, false, false);
    this.formant.set(s.formant, false, false);
    $("exFormantOn").checked = s.formantOn; this.formant.disabled = !s.formantOn;
    this._setBands(eqSpec(s)); $("exEqOn").checked = s.eqOn; this.eq.disabled = !s.eqOn;
    this._progress(null); this._note("Reading the song…"); this._setBusy(true, false);
    this.back.hidden = false;
    this.el.inert = false; this.el.setAttribute("aria-hidden", "false");
    requestAnimationFrame(() => this.el.classList.add("open"));
    focusInto(this.el);      // after the line above: the panel is hidden until it has "open", and a hidden element cannot take the focus (both run in the next frame, in this order)
    this._draw(); this._times();
    try {
      this.rate = deviceRate(this.player);
      // In the app: paged reads with the system decoder. In the browser: recognised formats are cut and decoded in chunks (chunked.js). Only when neither works is it decoded whole
      let src = canNativePcm(track.file, true) ? await openNativePcm(track.file, this.rate, PAGE).catch(() => null) : null;
      if (!src && canChunk(track.file, true)) src = await openChunked(track.file, this.rate, PAGE).catch(() => null);
      if (token !== this.token) { if (src) src.close(); return; }
      if (src) {
        this.src = src; this.rate = src.sampleRate; this.length = src.length;
        diagNote(`export panel: paged read, ${Math.round(src.duration)} s${src.kind ? ` (${src.kind})` : ""}`);
        if (!this.peaks && src.hasPeaks) src.peaks(1024, 0, 1024).then((rms) => {          // no waveform available: let the native side compute it (only a thousand numbers come back)
          if (token !== this.token || this.peaks || !rms.length) return;
          let m = 0; for (const v of rms) if (v > m) m = v;
          this.peaks = Float32Array.from(rms, (v) => (m > 0 ? v / m : 0)); this._draw(this.cursor);
        }, () => {});
        else if (!this.peaks) this._scanPeaks(src, token);
      } else {
        diagNote(`export panel: decode whole file of ${Math.round((track.file && track.file.size || 0) / 1048576)} MB`);
        let buf = await decodeFile(track.file, this.rate);
        if (token !== this.token) return;
        this.rate = buf.sampleRate;
        const ch = stereoOf(buf);                                // no copy: the two blocks the decoder returned (surround folded down into them, as for playback)
        buf = null;
        if (!this.peaks) this.peaks = computePeaks(ch);
        this.src = new MemorySource(ch, this.rate, PAGE, ch[0].length > PACK_AFTER_SEC * this.rate && lowMemory()); this.length = this.src.length;
      }
      this._note(this.src.packed ? PACKED_NOTE : ""); this._setBusy(false); this._draw(this.cursor); this._times();       // packed to 16 bits: tell the user
    } catch (err) {
      if (token !== this.token) return;
      this._note(`Unable to read this song: ${(err && err.message) || err}`, true);
    }
  }
  close() {
    this.token++;
    this._stopPreview();
    if (this.pv) { this.pv.destroy(); this.pv = null; }
    this.pvLoaded = false; this.cursor = null;
    if (this.stream) { try { this.stream.close(); } catch { /* already closed */ } this.stream = null; }
    this.busy = false; this._drop(); this.track = null;
    focusBack(this.el);
    this.el.classList.remove("open");
    this.el.inert = true; this.el.setAttribute("aria-hidden", "true");
    this.back.hidden = true;
    if (this.onclose) this.onclose();
  }

  /** release this song's audio: paged sources close the file on the native side; whole-song decodes free the memory right away (not waiting for garbage collection) */
  _drop() {
    if (this.src) { try { this.src.close(); } catch { /* already closed */ } this.src = null; }
    this.length = 0;
  }
  get ready() { return !!this.src; }
  /** no waveform available and the source cannot compute one: read through it section by section, drawing as it goes (what has been read appears first). Stops when the panel closes / the song changes */
  async _scanPeaks(src, token) {
    // each bin's loudness uses the same formula as computePeaks: RMS → divide by the maximum → ^0.8
    const bins = 1024, sum = new Float64Array(bins), cnt = new Float64Array(bins), per = src.length / bins, step = Math.round(src.sampleRate * 20);
    for (let at = 0; at < src.length; at += step) {
      let ch; try { ch = await src.readOut(at, Math.min(step, src.length - at)); } catch { return; }
      if (token !== this.token || this.src !== src) return;
      const L = ch[0], R = ch[1], stride = Math.max(1, Math.floor(per / 512));
      for (let i = 0; i < L.length; i += stride) { const b = Math.min(bins - 1, Math.floor((at + i) / per)); sum[b] += (L[i] * L[i] + R[i] * R[i]) / 2; cnt[b]++; }
      let max = 1e-9; const pk = new Float32Array(bins);
      for (let b = 0; b < bins; b++) { pk[b] = cnt[b] ? Math.sqrt(sum[b] / cnt[b]) : 0; if (pk[b] > max) max = pk[b]; }
      for (let b = 0; b < bins; b++) pk[b] = (pk[b] / max) ** 0.8;
      this.peaks = pk; this._draw(this.cursor);
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  // ---- parameters
  get params() {
    return { tempo: Math.min(TEMPO_MAX, Math.max(EXPORT_TEMPO_MIN, 2 ** this.speed.value)), pitchSemitones: this.pitch.value,
      formantEnabled: $("exFormantOn").checked, formantPreserve: false, formantSt: $("exFormantOn").checked ? this.formant.value : 0 };
  }
  get eqState() { return { on: $("exEqOn").checked, gains: this.eq.gains, freqs: this.bands.freqs, q: this.bands.q }; }
  /** the EQ bars: the set of bands given (5, or 10 when the detailed EQ is in use), at these gains */
  _setBands({ full, freqs, gains, q }) {
    this.bands = { freqs, q };
    $("exEqBands").classList.toggle("full", !!full);
    this.eq = new EqBands($("exEqBands"), { freqs, range: EQ_RANGE, gains, oninput: () => this._paramsChanged() });
  }
  _paramsChanged() {
    if (this.pv && this.pv.node) { this.pv.setParams(this.params); this.pv.setEq(this.eqState); }
    this._times();
  }
  /** reset everything: original tempo, no pitch change, formant 0, EQ flat and off, export the whole song */
  resetAll() {
    haptic("medium");
    this.speed.set(0, false); this.pitch.set(0, false); this.formant.set(0, false);
    $("exFormantOn").checked = true; this.formant.disabled = false;
    this.eq.set(this.bands.freqs.map(() => 0)); $("exEqOn").checked = false; this.eq.disabled = true;
    this.a = 0; this.b = 1;
    if (this.cursor != null && !(this.pv && this.pv.playing)) this.cursor = null;
    this._paramsChanged(); this._draw(this.cursor);
  }
  get duration() { return this.length ? this.length / this.rate : (this.track && this.track.duration) || 0; }

  // ---- waveform: the handles at both ends = which section to export; tapping / dragging elsewhere = where the preview plays
  _bindRange() {
    const el = $("exRange");
    let drag = null;
    const fracOf = (e) => { const r = el.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width))); };
    el.addEventListener("pointerdown", (e) => {
      if (!this.ready || this.busy) return;
      const f = fracOf(e), w = el.getBoundingClientRect().width, da = Math.abs(f - this.a) * w, db = Math.abs(f - this.b) * w;
      const which = Math.min(da, db) <= 22 ? (da <= db ? "a" : "b") : "seek";      // within 22 pixels of a handle counts as grabbing it
      drag = { id: e.pointerId, which };
      try { el.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }
      which === "seek" ? this._seekTo(f) : this._move(which, f);
    });
    el.addEventListener("pointermove", (e) => { if (drag && e.pointerId === drag.id) drag.which === "seek" ? this._seekTo(fracOf(e)) : this._move(drag.which, fracOf(e)); });
    const end = (e) => { if (drag && e.pointerId === drag.id) drag = null; };
    el.addEventListener("pointerup", end); el.addEventListener("pointercancel", end);
    // keyboards and screen readers: each handle is a slider (see index.html). Arrows move it 1 s, Page Up / Down 10 s, Home / End to the ends of the song
    for (const which of ["a", "b"]) $(which === "a" ? "exA" : "exB").addEventListener("keydown", (e) => {
      if (!this.ready || this.busy) return;
      const sec = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -10, PageUp: 10, Home: -Infinity, End: Infinity }[e.key];
      if (!sec) return;
      e.preventDefault(); e.stopPropagation();
      this._move(which, Math.max(0, Math.min(1, this[which] + sec / Math.max(MIN_SEC, this.duration))));
    });
  }
  /** preview plays from here (clamped to the selection). If previewing, jump straight there without stopping */
  _seekTo(f) {
    f = Math.max(this.a, Math.min(this.b - 0.002, f));
    this.cursor = f;
    if (this.pv && this.pv.playing) this.pv.seek(f * this.duration);
    this._draw(f);
  }
  _move(which, f) {
    const min = Math.min(1, MIN_SEC / Math.max(MIN_SEC, this.duration));
    if (which === "a") this.a = Math.max(0, Math.min(f, this.b - min)); else this.b = Math.min(1, Math.max(f, this.a + min));
    // selection changed: the preview does not stop; if the playing position falls outside the selection, pull it back to the selection's start
    if (this.cursor != null && (this.cursor < this.a || this.cursor >= this.b)) {
      this.cursor = this.a;
      if (this.pv && this.pv.playing) this.pv.seek(this.a * this.duration);
    }
    this._draw(this.cursor); this._times();
  }
  _times() {
    const d = this.duration, from = this.a * d, to = this.b * d, out = (to - from) / this.params.tempo;
    $("exFrom").textContent = fmtTime(from); $("exTo").textContent = fmtTime(to);
    for (const [id, f, sec] of [["exA", this.a, from], ["exB", this.b, to]]) { $(id).setAttribute("aria-valuenow", String(Math.round(f * 100))); $(id).setAttribute("aria-valuetext", fmtTime(sec)); }
    const mb = (out * this.rate * 2 * 3) / 1048576;
    $("exLen").textContent = d ? `Export ${fmtTime(out)} · about ${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB` : "";
    $("exInfo").textContent = d ? `${fmtTime(d)} · ${Math.round(this.rate / 100) / 10} kHz` : "";
  }
  _draw(cursor = this.cursor) {
    const el = $("exRange"), c = el.querySelector("canvas"), w = c.clientWidth, h = c.clientHeight;
    $("exA").style.left = `${this.a * 100}%`; $("exB").style.left = `${this.b * 100}%`;
    const cur = $("exCursor");
    cur.hidden = cursor == null; if (cursor != null) cur.style.left = `${cursor * 100}%`;
    if (w < 10 || h < 10) return;
    const dpr = Math.min(3, window.devicePixelRatio || 1), g = c.getContext("2d");
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const cs = getComputedStyle(el), on = cs.getPropertyValue("--wave-played").trim() || "#4b53e6", off = cs.getPropertyValue("--wave-rest").trim() || "rgba(60,62,100,.22)";
    const n = Math.max(8, Math.floor(w / (BAR_W + GAP))), bars = barsFromPeaks(this.peaks, n), mid = h / 2;
    for (let i = 0; i < n; i++) {
      const f = (i + 0.5) / n, bh = Math.max(2, (this.peaks ? bars[i] : 0.08) * (h - 6));
      g.fillStyle = f >= this.a && f <= this.b ? on : off;
      g.beginPath();
      g.roundRect(i * (BAR_W + GAP), mid - bh / 2, BAR_W, bh, BAR_W / 2);
      g.fill();
    }
  }

  // ---- preview
  async togglePreview() {
    if (this.pv && this.pv.playing) { this._stopPreview(); return; }
    if (!this.ready || this.busy) return;
    if (this.onpreview) this.onpreview();
    const token = this.token;
    if (!this.pv) {
      this.pv = new Player(); this.pv.setComp(compConfig(this.getSettings()));          // preview and export use the same compressor as the settings
      this.pv.onended = () => { this.cursor = null; this._stopPreview(); };
      this.pv.onprogress = (sec) => {
        if (!this.pv || !this.pv.playing) return;
        const f = sec / Math.max(0.001, this.duration);
        if (f >= this.b) { this.cursor = null; this._stopPreview(); return; }      // reached the end of the selection: stop, start from the beginning next time
        this.cursor = f; this._draw(f);
      };
    }
    await this.pv.init();
    if (token !== this.token || !this.ready) return;
    // hand to the preview player: play by page (fetching as needed), without sending another whole copy. Tapping anywhere on the waveform jumps there
    if (!this.pvLoaded) {
      this.pvLoaded = true;
      await this.src.getPage(0).catch(() => {}); if (token !== this.token || !this.pv || !this.src) return;
      this.pv.loadPaged(this.src, PAGE);
    }
    this.pv.setParams(this.params); this.pv.setEq(this.eqState);
    const start = this.cursor != null && this.cursor >= this.a && this.cursor < this.b ? this.cursor : this.a;
    this.cursor = start;
    this.pv.seek(start * this.duration);
    this.pv.play();
    $("exPreview").textContent = "Stop Preview";
    haptic("light");
  }
  _stopPreview() {
    if (this.pv && this.pv.node) this.pv.pause();
    $("exPreview").textContent = "Preview";
    this._draw(this.cursor);
  }

  // ---- export
  async run() {
    if (!this.ready || this.busy) return;
    this._stopPreview();
    const token = this.token, track = this.track, p = this.params, eq = this.eqState;
    const n = this.length, i0 = Math.floor(this.a * n), i1 = Math.max(i0 + 1, Math.floor(this.b * n));
    const nCh = 2, total = Math.max(1, Math.round((i1 - i0) / p.tempo));
    if (total * nCh * 3 > WAV_MAX_BYTES) { this._note("This selection would exceed 4 GB, more than a WAV file can hold. Choose a shorter range or a faster speed.", true); return; }
    this._setBusy(true); this._progress(0);
    const began = performance.now();
    diagNote(`song export start, ${Math.round((i1 - i0) / this.rate)} s, tempo ×${p.tempo}, pitch ${p.pitchSemitones}`);
    let io = null;
    try {
      // Compute continuously and write as it goes (the same processing thread as the stems panel, see stem-stream.js): the selection is fed to the engine block by block, and each block that comes out is written to the file.
      // Handed to the thread section by section: handing over and getting back the whole section before encoding the WAV would keep three copies of a long song (input, output, WAV) in memory at once
      const step = Math.max(4096, Math.round(this.rate * 2));
      io = this.stream = await openWorkerStream({ sampleRate: this.rate, tempo: p.tempo, pitchSemitones: p.pitchSemitones, formantSt: p.formantSt, formantEnabled: p.formantEnabled,
        eq, comp: compConfig(this.getSettings()), wasm: this.player.wasm || null, drop: 0 });
      if (token !== this.token) { io.close(); return; }
      const tag = [`×${p.tempo.toFixed(2)}`, p.pitchSemitones ? `${fmtSigned(p.pitchSemitones)}st` : ""].filter(Boolean).join(" ");
      const name = `${track.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 80)} (${tag}).wav`;
      const file = await openSave(name, "audio/wav");
      await file.write(new Uint8Array(wavHeader(nCh, total, this.rate)));
      let written = 0;
      for (let at = i0; at < i1; at += step) {
        const to = Math.min(i1, at + step), end = to >= i1;
        const pg = await this.src.readOut(at, to - at); if (token !== this.token) return;
        const same = pg[0].buffer === pg[1].buffer, L = same ? pg[0].slice() : pg[0], R = same ? pg[1].slice() : pg[1];      // the two channels read back natively are two views of the same memory: copy each before handing them to the thread separately
        const out = await io.feed([L, R], end);
        if (token !== this.token) return;
        const take = Math.min(out[0].length, total - written);
        if (take > 0) { await file.write(pcm24([out[0].subarray(0, take), out[1].subarray(0, take)])); written += take; }
        this._progress(Math.min(99, ((to - i0) / (i1 - i0)) * 99));
      }
      if (written < total) await file.write(new Uint8Array((total - written) * nCh * 3));      // a few samples short at the tail: pad with silence so the length written in the header matches
      io.close(); io = this.stream = null;
      if (token !== this.token) return;
      this._progress(100);
      diagNote(`song export done in ${Math.round((performance.now() - began) / 1000)} s`);
      const saved = await file.end();
      if (token !== this.token) return;
      haptic("success");
      this._note(saved === false ? "Not saved" : `${tr(isNative() ? "Export complete" : "Export complete. The file was saved to Downloads.")} · ${took(performance.now() - began)}${this.src && this.src.packed ? ` · ${tr("16-bit precision")}` : ""}`);
    } catch (err) {
      if (io) { try { io.close(); } catch { /* already closed */ } this.stream = null; }
      if (token !== this.token) return;
      this._note(`Export failed: ${(err && err.message) || err}`, true);
    }
    this._setBusy(false); this._progress(null);
  }
  /** on = nothing can be started (the song is being read, or an export is running); hard = an export is running: the parameters and the selection are locked too, since the file being written uses what they were at the start */
  _setBusy(on, hard = true) {
    const lock = on && hard;
    this.busy = lock;
    for (const id of ["exGo", "exPreview"]) $(id).disabled = on;
    $("exReset").disabled = lock;
    for (const part of this.el.querySelectorAll(".ex-params, .ex-range")) part.inert = lock;      // the keyboard too, not only the pointer (styles/export.css greys them out)
    this.el.classList.toggle("busy", lock);
  }
  /** export in progress: no progress bar, one line "Rendering audio…" (with a light sweeping over the text, like "Analysing…" on the main screen) plus a percentage. null = remove it */
  _progress(pct) {
    // written in the line under the title (normally "duration · sample rate"): that line is always there, so changing its text does not push anything below it
    const el = $("exInfo");
    if (pct == null) { if (el.classList.contains("shine")) { el.classList.remove("shine"); delete el.dataset.i18nSkip; el.textContent = this.infoText || ""; } return; }
    if (!el.classList.contains("shine")) { this.infoText = el.textContent; el.classList.add("shine"); el.dataset.i18nSkip = ""; $("exNote").textContent = ""; $("exNote").classList.remove("warn"); }
    el.textContent = `${tr("Rendering audio…")}${pct >= 1 && pct < 100 ? ` ${Math.floor(pct)}%` : ""}`;
  }
  _note(msg, warn = false) { const el = $("exNote"); el.textContent = msg; el.classList.toggle("warn", !!warn); }
}
