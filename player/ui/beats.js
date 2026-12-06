// beats.js — beats: which BPM each song uses and how its beat grid is computed (offset, first beat, off-beat); each song's own edits are stored in song-prefs.js.
// Other classes are reached as this.xxx (see part.js); start-up work goes in boot…, called in order by app.js.
import { haptic } from "../platform/haptics.js";
import { SongPrefs } from "../library/song-prefs.js";
import { engineParams } from "../core.js";
import { Part } from "./part.js";

export class Beats extends Part {
  halfMaps = new WeakMap();

  boot() {
    // Each song's own settings (edited BPM, adjusted beats, pinned grid, saved loop points): data and storage are SongPrefs in song-prefs.js.
    // These are thin wrappers around it: what the UI must update after a change (that row of the list, the sync multiplier, the metronome) is done here
    this.app.prefs = new SongPrefs();
  }
  /** this song's analysis is over and it has no BPM (it failed, or finished without finding a beat) and none was filled in by hand: "not detected", as opposed to "not measured yet" */
  noBpm(t) { return !!t && !(t.bpm > 0) && (t.status === "failed" || t.status === "done"); }
  beatOf(t) { return this.prefs.beat(t); }
  offsetOf(t) { return this.prefs.offset(t); }
  /** the grid-related parts of this song's analysis: the pinned copy if pinned, otherwise the library's current one */
  ana(t) { return this.prefs.ana(t); }
  setBeat(t, patch = {}) {
    if (!t) return;
    // the pinned grid was released: the song returns to the library's current analysis (BPM and grid may differ from the pinned copy); the list, sync multiplier and metronome follow
    if (this.prefs.setBeat(t, patch).released) {
      this.fixBpm(t); this.trackList.renderRow(t);
      if (t === this.loader.current) this.playback.applyParams();
      if (this.settings.sortBy === "bpm") this.trackList.scheduleRelist();
    }
    this.prefs.touched(t);
  }
  /**
   * The metronome's beats. Based on "the BPM actually being played": with sync on and this song aligned at half / double time, the aligned BPM is used
   * (measured 75, aligned to 128 as 150, so beats come at 150's density, which times the multiplier is exactly the 128 on screen), not the measured number as is.
   * The multiplier (tempo change) is not handled here: the metronome converts song positions to time by the playback multiplier itself
   */
  gridOf(t) {
    if (!t || !(t.bpm > 0)) return null;
    const A = this.ana(t), p = engineParams(t, this.settings), bpm = p.lock ? p.lock.bpm : t.bpm, mine = this.beatOf(t), per = mine.per || A.beatsPerBar || 4;
    // off-beat: when the user's setting differs from the detected one, shift by another half beat on the detected grid (half a beat of the song itself, not after sync alignment)
    const shift = (this.halfOn(t) ? 1 : 0) - (A.halfShift ? 1 : 0);
    const detected = A.barOffset == null ? null : ((Math.round((A.barOffset * bpm) / t.bpm) % per) + per) % per;
    // tracks whose tempo drifts: use the beat-by-beat table found during analysis (only when the BPM is the detected value; an edited or tagged BPM follows the straight grid)
    const map = A.beats && A.beats.length >= 8 && t.bpmFrom === "auto" ? { beats: this.shiftedMap(A.beats, shift), mapBpm: t.bpm } : null;
    const bar = mine.bar == null ? null : Math.round((mine.bar * bpm) / (mine.barBpm || t.bpm));      // converted by the current grid's density (see beatOf)
    return { bpm, anchor: (A.anchor || 0) + (shift * 30) / t.bpm, beatsPerBar: per, barOffset: bar != null ? ((bar % per) + per) % per : detected, ...map };
  }
  /** whether this song counts as off-beat now (the grid shifted half a beat from the detected on-beat): the user's setting if set, otherwise detection (half-beat fix) */
  halfOn(t) { const mine = this.beatOf(t).half; return mine != null ? mine : !!this.ana(t).halfShift; }
  /** shift a per-beat table by half a beat (dir = 1 later, −1 earlier: each beat becomes the midpoint with the next / previous beat). Computed once per table and direction (the metronome decides whether the grid changed by "is it the same table") */
  shiftedMap(beats, dir) {
    if (!dir || beats.length < 2) return beats;
    let m = this.halfMaps.get(beats);
    if (!m) this.halfMaps.set(beats, (m = {}));
    if (!m[dir]) {
      const n = beats.length;
      m[dir] = beats.map((b, i) => dir > 0 ? (i + 1 < n ? (b + beats[i + 1]) / 2 : b + (b - beats[i - 1]) / 2) : (i > 0 ? (beats[i - 1] + b) / 2 : b - (beats[1] - b) / 2));
    }
    return m[dir];
  }
  /** set whether this song is off-beat (not stored when it matches detection: it follows detection from then on) */
  setHalf(t, on) {
    if (!t) return;
    haptic("tick");
    this.setBeat(t, { half: on === !!this.ana(t).halfShift ? null : on });
    if (t === this.loader.current) this.metro.setGrid(this.gridOf(this.loader.current), this.offsetOf(this.loader.current) / 1000);
    this.trackList.renderRow(t);
    if (this.rowMenu.menuTrack === t) { this.beatPanel.renderBeat(); this.rowMenu.renderRowMenuMain(t); }
  }
  // each song's manually fine-tuned BPM. The list, sync and metronome all use the edited value; the detected value stays in t._auto and can be restored any time
  /** apply the BPM this song should use to it (reapplied every time the library writes a detected value) */
  fixBpm(t) { this.prefs.applyBpm(t, this.settings.tagBpm); }
  setBpmFix(t, bpm) {
    if (!t) return;
    this.prefs.setBpm(t, bpm);
    this.prefs.touched(t);
    this.fixBpm(t);
    this.trackList.renderRow(t);
    if (t === this.loader.current) { this.playback.applyParams(); this.beatPanel.renderMetro(); }
    if (this.settings.sortBy === "bpm") this.trackList.scheduleRelist();
  }
}

Beats.uses = ["beatPanel","loader","playback","rowMenu","trackList"];
Beats.shares = ["metro","prefs","settings"];
