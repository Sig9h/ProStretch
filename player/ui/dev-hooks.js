// dev-hooks.js — entry points for tests and debugging: window.__player (end-to-end tests and the loop stress test drive the player through it; tests call mute(true) before playing),
// the switches in the page URL (?mute=1, ?fakesep=1, ?colors=1, ?debug=1) and the "preview waveform loading" debug button at the bottom of settings. Normal use never goes through here.
// Whatever window.__player exposes is what tests may rely on: keep it unchanged when moving code around (see test/player/e2e/ and player/README.md).
import { Player } from "../audio/player.js";
import { glassMetrics, glassRefracts } from "../widgets/glass.js";
import { haptic } from "../platform/haptics.js";
import { $ } from "./dom.js";
import { sanitizeLoops } from "../core.js";
import { Part } from "./part.js";

export class DevHooks extends Part {
  waveDemoRun = 0;

  boot() {
    const self = this;
    window.__player = { get stemPanel() { return self.sheets.stemPanel; }, get stemsUi() { return self.sheets.stemsUi; }, lib: this.lib, player: this.player, settings: this.settings, loadFiles: this.picker.loadFiles, processSongs: this.picker.processSongs, playTrack: this.loader.playTrack, islandToast: this.toast.islandToast, glow: this.spectrum.glow, wave: this.nowBar.wave, aurora: this.spectrum.aurora, scope: this.spectrum.scope, metro: this.metro, exportPanel: this.sheets.exportPanel, openExport: this.sheets.openExport, setListMode: this.trackList.setListMode, setMode: this.queue.setMode, view: this.trackList.view, glassMetrics, glassRefracts,
      mute: this.mute, get current() { return self.loader.current; }, get order() { return self.queue.order; }, get prefetch() { return self.loader.prefetch; },
      // for tests (the loop stress test drives it from here, see "Loop stress test" in the README)
      loop: { get state() { return { ...self.detailView.loopState(), saved: [...self.prefs.loopsOf(self.loader.current)] }; }, use: this.detailView.useLoop, toggle: this.detailView.toggleLoop, setA: this.detailView.setLoopA, setB: this.detailView.setLoopB, scale: this.detailView.scaleLoop, clear: this.detailView.clearLoop, save: this.detailView.saveLoop, seekTo: this.playback.seekTo, rawPos: this.detailView.rawPos, heardPos: this.detailView.heardPos, speedKnob: this.tempo.speedKnob, pitchKnob: this.tempo.pitchKnob, togglePlay: this.playback.togglePlay,
        put(list) { if (self.loader.current) { self.detailView.storeLoops(self.loader.current, sanitizeLoops(list)); self.detailView.renderLoop(); } } } };
    $("waveDemo").onclick = this.waveDemo;
    // switches in the page URL
    const flag = (name) => new RegExp(`[?&]${name}=1(&|$)`).test(location.search);
    if (flag("mute")) this.mute(true);                          // starts muted (silent while testing)
    if (flag("fakesep")) globalThis.__playerFakeSep = true;     // separation does not really run the model (see _fakeSeparate in stem-sheet.js)
    // the flowing wave's colour panel (see color-panel.js)
    if (flag("colors")) import("./color-panel.js").then((m) => m.mountColorPanel(this.spectrum.glow)).catch((e) => console.warn("color panel:", e));
    // ?debug=1 shows the two debug rows in settings ("Show Debug Info", "Preview Waveform Loading") and the debug text at the top of the screen (test builds have it, release builds do not);
    // without it the text is not shown even if "Show Debug Info" is stored as on
    document.documentElement.classList.toggle("debug-build", flag("debug"));
    if (flag("debug")) this.panel.setDebug(true);
  }
  /** silence everything the page plays (the player, the export preview, and through window.__playerMuted the stem preview in stem-sheet.js) */
  mute(on = true) { window.__playerMuted = on; Player.muted = on; this.player.setMuted(on); if (this.sheets.exportPanel.pv) this.sheets.exportPanel.pv.setMuted(on); }
  // for debugging: preview how the waveform loads (the button at the bottom of settings): long paged songs are really reread; other songs play their existing waveform from left to right (about 4 s);
  // with no song playing, only the light sweeps for 3 s
  waveDemo() {
    haptic("light");
    const run = ++this.waveDemoRun, t = this.loader.current;
    if (this.panel.quickIsOpen()) this.panel.closeQuick();
    this.nowBar.waveLoading(false); this.nowBar.wavePeaks(null); this.nowBar.waveLoading(true);
    if (t && this.player.paged && this.player.paged.source) { t.peaks = null; this.loader.pagedPeaks(t, this.player.paged.source); return; }
    this.loader.cancelPeaks();                                                // the one really being read: stop it
    const peaks = t && t.peaks, t0 = performance.now(), total = peaks ? 4000 : 3000;
    const step = (now) => {
      if (run !== this.waveDemoRun || this.loader.current !== t) return;
      const f = (now - t0) / total;
      if (f >= 1) { if (peaks) this.nowBar.wavePeaks(peaks); else this.nowBar.waveLoading(false); return; }
      if (peaks) this.nowBar.wavePeaks(peaks, Math.floor(f * 40) / 40);
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
}

DevHooks.uses = ["detailView","loader","nowBar","panel","picker","playback","queue","sheets","spectrum","tempo","toast","trackList"];
DevHooks.shares = ["lib","metro","player","prefs","settings"];
