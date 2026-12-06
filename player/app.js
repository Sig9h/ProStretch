// app.js — ProStretch's interface: pick a folder → BPM measured in the background → songs play one after another; optionally every song is synced to the same BPM
// (when the next song starts, its multiplier is set from its BPM), two knobs for tempo / pitch, formant and more in the secondary menu.
//
// This file does one thing: build the pieces and start them in order. Each piece is a class (each with its own job, described at the top of its file), all in ui/:
//   shell.js             Shell           the outer shell
//   playback.js          Playback        playing songs
//   track-loader.js      TrackLoader     loading a song
//   play-queue.js        PlayQueue       play order
//   toast.js             Toast           a notice that drops from the top of the screen (and goes away after a second or so)
//   beats.js             Beats           beats
//   picker.js            Picker          choosing songs
//   now-bar.js           NowBar          the top bar and the text in the playback area
//   detail-view.js       DetailView      the detail view
//   track-list.js        TrackList       the song list
//   tempo-controls.js    TempoControls   tempo and pitch
//   settings-panel.js    SettingsPanel   the settings panel
//   popups.js            Popups          small pop-ups
//   sound-panel.js       SoundPanel      sound effects
//   beat-panel.js        BeatPanel       metronome and beats
//   row-menu.js          RowMenu         the long-press menu of a song
//   sheets.js            Sheets          the seam between the two bottom sheets and the player
//   spectrum.js          Spectrum        the playback area's wave animation (flowing / scrolling) and what drives it
//   shortcuts.js         Shortcuts       keyboard shortcuts (computers, tablets with keyboards)
//   drop-zone.js         DropZone        dragging folders / songs into the window
//   dev-hooks.js         DevHooks        entry points for tests and debugging (window.__player, the switches in the page URL)
//   diag-page.js         DiagPage        the diagnostic log page in settings, and the "did not exit normally last time" prompt at launch
import { Part } from "./ui/part.js";
import { Shell } from "./ui/shell.js";
import { Playback } from "./ui/playback.js";
import { TrackLoader } from "./ui/track-loader.js";
import { PlayQueue } from "./ui/play-queue.js";
import { Toast } from "./ui/toast.js";
import { Beats } from "./ui/beats.js";
import { Picker } from "./ui/picker.js";
import { NowBar } from "./ui/now-bar.js";
import { DetailView } from "./ui/detail-view.js";
import { TrackList } from "./ui/track-list.js";
import { TempoControls } from "./ui/tempo-controls.js";
import { SettingsPanel } from "./ui/settings-panel.js";
import { Popups } from "./ui/popups.js";
import { SoundPanel } from "./ui/sound-panel.js";
import { BeatPanel } from "./ui/beat-panel.js";
import { RowMenu } from "./ui/row-menu.js";
import { Sheets } from "./ui/sheets.js";
import { Spectrum } from "./ui/spectrum.js";
import { Shortcuts } from "./ui/shortcuts.js";
import { DropZone } from "./ui/drop-zone.js";
import { DevHooks } from "./ui/dev-hooks.js";
import { DiagPage } from "./ui/diag-page.js";

const PARTS = { shell: Shell, playback: Playback, loader: TrackLoader, queue: PlayQueue, toast: Toast, beats: Beats, picker: Picker, nowBar: NowBar, detailView: DetailView, trackList: TrackList, tempo: TempoControls, panel: SettingsPanel, popups: Popups, sound: SoundPanel, beatPanel: BeatPanel, rowMenu: RowMenu, sheets: Sheets, spectrum: Spectrum, keys: Shortcuts, drop: DropZone, devHooks: DevHooks, diagPage: DiagPage };
/**
 * registry: every piece (app.playback…) and the objects everyone uses, added by the pieces as they start:
 *   lib, player, metro, media   playback.boot1
 *   prefs                       beats.boot
 *   settings                    shell.boot1
 *   session                     playback.boot2
 * A piece reaches them as this.lib… after naming them in its `shares` (see part.js); nothing may read one before the step that makes it
 */
const app = {};
for (const [key, Cls] of Object.entries(PARTS)) { Part.link(Cls); app[key] = new Cls(app); }
// start-up: each piece's boot runs in this order (building objects, binding events); the order matters. The last step lets the splash leave: the page is set up
const BOOT = ["playback.boot1", "beats.boot", "shell.boot1", "picker.boot", "loader.boot", "playback.boot2", "nowBar.boot", "detailView.boot", "tempo.boot", "panel.boot", "sound.boot", "beatPanel.boot", "popups.boot", "queue.boot", "trackList.boot", "sheets.boot", "rowMenu.boot", "spectrum.boot", "shell.boot2", "keys.boot", "drop.boot", "shell.firstRender", "devHooks.boot", "diagPage.boot", "spectrum.splashReady"];
for (const step of BOOT) { const [key, method] = step.split("."); app[key][method](); }
