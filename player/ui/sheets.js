// sheets.js — the seam between the two bottom sheets and the player: building the export panel, the stems panel and the Models page, and the "vocals only" formant.
// Other classes are reached as this.xxx (see part.js); start-up work goes in boot…, called in order by app.js.
import { ExportPanel } from "./exporter.js";
import { haptic } from "../platform/haptics.js";
import { $ } from "./dom.js";
import { StemsUi } from "../stems/stems-ui.js";
import { StemPanel } from "../stems/stem-sheet.js";
import { openVocals } from "../stems/stem-play.js";
import { Part } from "./part.js";

export class Sheets extends Part {
  #stemsUi;
  #exportPanel;
  #separatedKeys = new Set();       // songs separated into stems (cacheKey): the "separated" mark in the list
  #stemPanel = null;

  // readable but not writable by other pieces (changes only through this class's methods)
  get separatedKeys() { return this.#separatedKeys; }
  get stemPanel() { return this.#stemPanel; }
  get stemsUi() { return this.#stemsUi; }
  get exportPanel() { return this.#exportPanel; }
  boot() {
    this.#exportPanel = new ExportPanel({
      player: this.player, getSettings: () => this.settings,
      onpreview: () => { if (this.playback.wantPlaying || this.player.playing) this.playback.togglePlay(); },      // the song playing stops first while previewing
    });
    for (const b of $("formantMode").querySelectorAll("[data-v]")) b.onclick = async () => {
      if (this.settings.formantMode === b.dataset.v) return;
      haptic("selection"); this.settings.formantMode = b.dataset.v; this.shell.saveSettings(); this.renderFormantMode();
      if (this.settings.formantOn) await this.reloadForFormant();          // the formant is off: what plays is plain 2-channel anyway, no need to reload
    };
    this.#stemsUi = new StemsUi({
      tracks: () => this.lib.tracks, closeSettings: () => { if (this.panel.quickIsOpen()) this.panel.closeQuick(); },
      openSheet: (t) => { if (this.panel.quickIsOpen()) this.panel.closeQuick(); this.trackList.closeSortMenu(); this.#stemPanel.open(t); },
      onKeys: (set) => {
        const cur = this.loader.current, had = !!cur && this.#separatedKeys.has(cur.key);
        this.#separatedKeys = set; this.renderFormantMode();
        for (const [id, el] of this.trackList.rows) { const t = this.lib.tracks[id]; if (t) this.trackList.renderRow(t, el); }
        // the song playing gained or lost its stems while "vocals only" is chosen: load it again with the other kind of source
        if (cur && had !== set.has(cur.key) && this.settings.formantOn && this.settings.formantMode === "advanced") this.reloadForFormant();
      },
      $, settings: this.settings, saveSettings: this.shell.saveSettings, toast: (text) => this.toast.islandToast(text), haptic,
      closeRowMenu: () => this.rowMenu.closeRowMenu(), menuTrack: () => this.rowMenu.menuTrack,
      confirm: (text, yes) => this.popups.askConfirm(text, yes),
      openModels: () => { this.panel.openQuick(); this.panel.goPage("models", false); },
      // ?modelsrc=URL in the page URL: one more model source for this visit (for development and testing; https and localhost only)
      extraSources: [...new URLSearchParams(location.search).getAll("modelsrc"), ...[document.querySelector('meta[name="app-models"]')?.content].filter(Boolean)],      // the latter: the model shipped inside the app package (build-web.mjs)
      bundledSources: [document.querySelector('meta[name="app-models"]')?.content].filter(Boolean),      // the copy shipped with the package: its models are installed automatically at start-up (no need to tap "download")
    });
    setTimeout(() => this.#stemsUi.installBundled(), 1200);            // install once the UI has appeared, so start-up is not slowed down
    this.#stemPanel = new StemPanel({
      stems: this.#stemsUi.stems, player: this.player, getSettings: () => this.settings, installed: () => this.#stemsUi.installed(),
      pause: () => { if (this.playback.wantPlaying || this.player.playing) this.playback.togglePlay(); },
      askNumber: (spec) => this.tempo.askNumber(spec),
      toast: (text) => this.toast.islandToast(text), openModels: () => { this.panel.openQuick(); this.panel.goPage("models", false); },
      onchange: (t) => { this.#stemsUi.forget(t.key); },
    });
  }
  /**
   * Songs opened only to be processed (see processSongs in picker.js): the export panel (stems = false) or the "Separate and Export" panel for the first one;
   * when that panel closes and songs are left, ask whether to go on to the next (so a long row of songs can be abandoned at any point).
   */
  processQueue(tracks, stems) {
    const panel = stems ? this.#stemPanel : this.#exportPanel, rest = [...tracks];
    const next = () => {
      const t = rest.shift();
      if (!t) { panel.onclose = null; return; }
      panel.onclose = async () => {
        panel.onclose = null;
        if (rest.length && (await this.popups.askConfirm(rest.length === 1 ? "1 song left. Continue?" : `${rest.length} songs left. Continue with the next one?`, "Next"))) next();
      };
      if (this.panel.quickIsOpen()) this.panel.closeQuick();
      this.trackList.closeSortMenu(); this.rowMenu.closeRowMenu();
      panel.open(t);
    };
    if (stems && !this.#stemsUi.installed().length) { panel.open(tracks[0]); return; }      // no model installed yet: the panel says so and shows the models page; the row ends here
    next();
  }
  openExport(t) { if (this.panel.quickIsOpen()) this.panel.closeQuick(); this.trackList.closeSortMenu(); this.rowMenu.closeRowMenu(); this.#exportPanel.open(t); }
  /** Whether this song should play as "vocals only" right now: formant on, advanced chosen in settings, separated, with the vocal stem stored → the vocal reader; otherwise null.
   *  With the formant off it does not take over: nothing needs to apply to the vocals only, so it plays as plain 2 channels (one engine, sounding the same as an unseparated song) */
  async vocalsFor(track) {
    if (!this.settings.formantOn || this.settings.formantMode !== "advanced" || !this.#separatedKeys.has(track.key)) return null;
    try { return await openVocals(this.#stemsUi.stems, track.key, this.player.sampleRate); } catch { return null; }
  }
  /** whether "vocals only" applies changed (formant switch, basic / advanced): reload this song with the other kind of source (2 ↔ 4 channels), continuing from where it was */
  async reloadForFormant() {
    const t = this.loader.current; if (!t) return;
    const pos = this.player.position, was = this.playback.wantPlaying, loop = this.detailView.loopState();
    await this.loader.playTrack(t, { autoplay: was, dir: 0 });
    if (this.loader.current !== t) return;
    this.detailView.restoreLoop(loop);                           // loading cleared the A–B loop: it is the same song, so the loop stays
    if (pos > 1 && pos < this.player.duration - 2) this.playback.seekTo(pos);
  }
  /** the formant switch moved: with "advanced" chosen and a vocal stem for this song → reload (on = attach the vocals, off = back to the plain source) */
  async formantSwitched() {
    this.renderFormantMode();
    const t = this.loader.current;
    if (t && this.settings.formantMode === "advanced" && this.#separatedKeys.has(t.key)) await this.reloadForFormant();
  }
  /** "basic / advanced" under the formant section: only shown when the song playing has been separated and has vocals */
  async renderFormantMode() {
    const t = this.loader.current, row = $("formantModeRow");
    let ok = false;
    if (t && this.#separatedKeys.has(t.key)) { try { const inf = await this.#stemsUi.info(t); ok = !!inf && inf.stems.includes("vocals"); } catch { ok = false; } }
    if (t !== this.loader.current) return;
    row.hidden = !ok;
    for (const b of $("formantMode").querySelectorAll("[data-v]")) b.setAttribute("aria-checked", String(b.dataset.v === this.settings.formantMode));
    for (const b of $("formantMode").querySelectorAll("[data-v]")) b.disabled = !this.settings.formantOn;       // formant off: neither choice has any effect, so it greys out together with the slider
    row.classList.toggle("off", !this.settings.formantOn);
    $("formantModeNote").textContent = !this.settings.formantOn ? "Formant is off" : this.settings.formantMode === "advanced" ? "Vocals only; the backing is left unchanged" : "The whole song";
  }
  /** whether one of the bottom sheets is open (export, separate & export, the dialog before separating everything) */
  sheetOpen() { return this.#exportPanel.isOpen || this.#stemPanel.isOpen || this.#stemsUi.sheet.classList.contains("open"); }
  /**
   * Escape: the open sheet gets what a tap on its backdrop gets, so each sheet's own rule decides (a running separation is not stopped by it).
   * Returns whether a sheet was open
   */
  dismissSheet() {
    if (this.#exportPanel.isOpen) this.#exportPanel.back.click();
    else if (this.#stemPanel.isOpen) this.#stemPanel.back.click();
    else if (this.#stemsUi.sheet.classList.contains("open")) this.#stemsUi.sheetBack.click();
    else return false;
    return true;
  }
  /** settings turned to the "Models" page: refresh what is installed, what can be installed, and how much space is used */
  openModelsPage() { this.#stemsUi.openPage(); }
  /** the "Separate & Export…" row in the long-press menu: redraw it for the song whose menu is open */
  renderStemRow() { this.#stemsUi.renderRow(); }
}

Sheets.uses = ["detailView","loader","panel","playback","popups","rowMenu","shell","tempo","toast","trackList"];
Sheets.shares = ["lib","player","settings"];
