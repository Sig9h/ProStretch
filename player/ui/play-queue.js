// play-queue.js — play order: following the list's sort order (shuffled in shuffle mode), which folder playback stays within, what comes next, the four play modes.
// Other pieces are reached as this.xxx (see part.js).
import { haptic } from "../platform/haptics.js";
import { $ } from "./dom.js";
import { playOrder, stepIndex, inFolder, PLAY_MODES, PLAY_MODE_NAMES, modeFlags, viewTracks } from "../core.js";
import { MODE_SHORT } from "./app-const.js";
import { Part } from "./part.js";

// loop and one are adapted from Lucide's "repeat" and order from Lucide's "arrow-right-to-line" (ISC, Copyright (c) 2026 Lucide Icons and Contributors), shuffle from Feather's "shuffle"
// (MIT, Copyright (c) 2013-2023 Cole Bemis); licence texts in THIRD_PARTY_NOTICES.md and on the app's Open Source Licenses page
const MODE_ICONS = {
  order: "M4 12h12M12 7l5 5-5 5M20.5 6v12",
  loop: "M17 3l4 4-4 4M3 11v-1a3 3 0 0 1 3-3h15M7 21l-4-4 4-4M21 13v1a3 3 0 0 1-3 3H3",
  one: "M17 3l4 4-4 4M3 11v-1a3 3 0 0 1 3-3h15M7 21l-4-4 4-4M21 13v1a3 3 0 0 1-3 3H3M10.9 10.4l1.5-1v5.6",
  shuffle: "M16 4h4v4M4 19L20 4M20 16v4h-4M14.5 14.5L20 20M4 5l4.5 4.5",
};

export class PlayQueue extends Part {
  #order = [];                     // play order (a permutation of track ids)
  playDir = null;                 // playback stays within this folder (including subfolders): the folder of the song that was tapped; null = all songs
  get order() { return this.#order; }
  boot() {
    $("modeBtn").onclick = this.nextMode;
  }
  /** the mode button (M on the keyboard): on to the next of the four play modes */
  nextMode() { haptic("light"); this.setMode(PLAY_MODES[(PLAY_MODES.indexOf(this.settings.mode) + 1) % PLAY_MODES.length]); }
  flags() { return modeFlags(this.settings.mode); }
  /** play order: the list's sorted order; shuffle mixes it on top of that (first goes first) */
  rebuildOrder(first = this.loader.current ? this.loader.current.id : null) {
    const anchor = first != null ? this.lib.tracks[first] : this.loader.current;
    if (this.playDir != null && (!this.trackList.folderMode() || (anchor && !inFolder(anchor.dir, this.playDir)))) this.playDir = null;        // the song to play is not in that folder: back to all songs
    const ids = viewTracks(this.lib.tracks, { dir: this.playDir, deep: true, sortBy: this.settings.sortBy, desc: this.settings.sortDesc }).map((t) => t.id);
    if (!this.flags().shuffle) { this.#order = ids; return; }
    const k = first != null ? ids.indexOf(first) : -1;
    this.#order = playOrder(ids.length, { shuffle: true, first: k >= 0 ? k : null }).map((i) => ids[i]);
  }
  /** the values the list is sorted by changed (a BPM was measured or corrected, a length became known): the play order follows the list again; the pre-decoded song is released only if it is no longer next */
  resort() {
    if (this.flags().shuffle || this.settings.sortBy === "default") return;
    const before = this.upcoming(1)[0];
    this.rebuildOrder();
    if (this.upcoming(1)[0] !== before) this.loader.rearmPrefetch();
  }
  /**
   * The folder was read again: songs were added or are gone (before = the list as it was, which the order's ids still mean). The order follows the list;
   * a shuffled order is not mixed again: what has been played and what comes next stay, and the added songs land at random places among what is still to come
   */
  songsChanged(before) {
    if (!this.flags().shuffle) this.rebuildOrder();
    else {
      const here = new Set(this.lib.tracks), list = this.#order.map((id) => before[id]).filter((t) => here.has(t)), had = new Set(list);
      const from = list.indexOf(this.loader.current) + 1;
      for (const t of viewTracks(this.lib.tracks, { dir: this.playDir, deep: true })) if (!had.has(t)) list.splice(from + Math.floor(Math.random() * (list.length - from + 1)), 0, t);
      this.#order = list.map((t) => t.id);
    }
    if (this.loader.prefetch && this.loader.prefetch.track !== this.nextPlayable(1)) this.loader.rearmPrefetch();
  }
  /** the next few songs to play (in play order) */
  upcoming(n) {
    const out = [];
    let id = this.loader.current ? this.loader.current.id : null;
    for (let i = 0; i < n; i++) {
      id = id == null ? this.#order[0] : stepIndex(this.#order, id, 1, this.flags().repeat);
      if (id == null) break;
      const t = this.lib.tracks[id];
      if (!t || out.includes(t)) break;
      out.push(t);
    }
    return out;
  }
  nextPlayable(step) {
    let id = this.loader.current ? this.loader.current.id : null;
    for (let guard = 0; guard < this.lib.tracks.length; guard++) {
      id = id == null ? this.#order[0] : stepIndex(this.#order, id, step, this.flags().repeat);
      if (id == null) return null;
      if (!this.lib.tracks[id].unplayable) return this.lib.tracks[id];
    }
    return null;
  }
  renderMode() {
    $("modeIcon").setAttribute("d", MODE_ICONS[this.settings.mode]);
    $("modeLabel").textContent = MODE_SHORT[this.settings.mode];
    this.playback.fitBar();
    $("modeBtn").setAttribute("aria-label", `Play mode: ${PLAY_MODE_NAMES[this.settings.mode]}`);
    $("modeBtn").classList.toggle("on", this.settings.mode === "one" || this.settings.mode === "shuffle");
  }
  setMode(mode) {
    this.settings.mode = mode;
    this.shell.saveSettings(); this.rebuildOrder(); this.renderMode();
    this.loader.rearmPrefetch();
    this.toast.islandToast(`Mode: ${PLAY_MODE_NAMES[mode]}`, MODE_ICONS[mode]);
  }
  /** which folder playback stays within (null = all songs). Only recorded; to reorder by it right away use playWithin */
  setPlayDir(dir) { this.playDir = dir; }
  /** this song was tapped in the list: it is in folder dir. If the folder changed, the order is rebuilt (with this song first) */
  playWithin(dir, id) { if (dir !== this.playDir) { this.playDir = dir; this.rebuildOrder(id); } }
}

PlayQueue.uses = ["loader","playback","shell","toast","trackList"];
PlayQueue.shares = ["lib","settings"];
