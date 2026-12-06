// beat-panel.js — metronome and beats: the metronome switch and volume, the "Adjust Beat" page (offset, first beat, beats per bar, off-beat).
// Other pieces are reached as this.xxx (see part.js).
import { BarSlider } from "../widgets/slider.js";
import { haptic } from "../platform/haptics.js";
import { signed } from "./number-menu.js";
import { $ } from "./dom.js";
import { effectiveBpm, beatPhase, firstBeatAt } from "../core.js";
import { Part } from "./part.js";

export class BeatPanel extends Part {
  beatTimer = 0;
  boot() {
    this.metroOffset = new BarSlider($("metroOffset"), {
      min: -500, max: 500, step: 1, tick: 10, value: 0, def: 0, origin: 0, label: "Offset for This Song", format: (v) => signed(v, " ms"),
      oninput: (v) => { if (this.beatTrack() && this.beatTrack() === this.loader.current) this.metro.setOffset(v / 1000); },
      onchange: (v) => { const t = this.beatTrack(); if (t) { this.beats.setBeat(t, { ms: v }); this.beatChanged(t); } },
    });
    // "This is beat one": while listening, tap on the first beat of a bar; the beat nearest that moment moves exactly there, and accents fall on it from then on
    $("metroFirst").onclick = () => {
      const t = this.beatTrack();
      if (!t || t !== this.loader.current) return;
      const grid = this.beats.gridOf(t), pos = this.metro.position() ?? this.player.position;
      const r = firstBeatAt(grid, pos);
      if (!r) return;
      haptic("medium");
      this.beats.setBeat(t, { ms: r.offset * 1000, bar: r.barOffset, barBpm: grid.bpm });
      this.beatChanged(t);
    };
    $("metroReset").onclick = () => {
      const t = this.beatTrack();
      if (!t) return;
      haptic("light"); this.beats.setBeat(t, { ms: 0, bar: null, per: null, half: null });
      this.beatChanged(t); this.trackList.renderRow(t);
    };
    $("metroHalf").onchange = () => this.beats.setHalf(this.beatTrack(), $("metroHalf").checked);
    // time signature: beats per bar (2–12). Detection only distinguishes 3 / 4 / 5; anything else is set by hand
    for (const [id, d] of [["meterDown", -1], ["meterUp", 1]]) $(id).onclick = () => {
      const t = this.beatTrack(), g = t ? this.beats.gridOf(t) : null;
      if (!g) return;
      haptic("tick");
      this.beats.setBeat(t, { per: Math.min(12, Math.max(2, g.beatsPerBar + d)) });
      this.beatChanged(t);
    };
    // move the first beat one beat earlier / later (in the music-theory sense: the accent moves to the previous / next beat; the beats themselves stay put)
    for (const [id, d] of [["barPrev", -1], ["barNext", 1]]) $(id).onclick = () => {
      const t = this.beatTrack(), g = t ? this.beats.gridOf(t) : null;
      if (!g) return;
      haptic("tick");
      const per = g.beatsPerBar;
      this.beats.setBeat(t, { bar: ((((g.barOffset ?? 0) + d) % per) + per) % per, barBpm: g.bpm });
      this.beatChanged(t);
    };
    this.metroVol = new BarSlider($("metroVol"), {
      min: 0, max: 1, step: 0.05, value: this.settings.metroVol, def: 0.6, label: "Metronome Volume", format: (v) => `${Math.round(v * 100)}%`,
      oninput: (v) => { this.settings.metroVol = v; this.metro.vol = v; },
      onchange: this.shell.saveSettings,
    });
  }
  // ---- this song's own beats (long-press the song in the list → "Adjust Beat"): time signature, first beat, off-beat, metronome offset, all stored under this song.
  // Like "Adjust BPM", it is in the song's menu and works for any song ("This is beat one" needs the song to be playing).
  // the metronome page keeps only what is the same for every song: on / off, volume
  beatTrack() { return this.rowMenu.menuTrack; }
  /** adjusting the song playing: the metronome switches to the new beats at once */
  beatChanged(t) {
    if (t === this.loader.current) { this.metro.setGrid(this.beats.gridOf(this.loader.current), this.beats.offsetOf(this.loader.current) / 1000); this.nowBar.updateBpmBadge(); }      // the "3/4" at the top changes too (otherwise it would only refresh at the next tempo change)
    this.renderBeat(); this.rowMenu.renderRowMenuMain(t);
  }
  /** the "Adjust Beat" page (when the menu is open on this page) */
  renderBeat() {
    const t = this.beatTrack();
    if (!t || $("rmBeat").hidden) return;
    const has = t.bpm > 0, mine = this.beats.beatOf(t), live = t === this.loader.current && (this.player.playing || this.playback.wantPlaying);
    // the offset reaches half a beat either way: ±500 ms covers every song from 60 BPM up, slower ones get ±1000 (half a beat at 30 BPM)
    const reach = has && this.beats.gridOf(t).bpm < 60 ? 1000 : 500;
    this.metroOffset.setRange(-reach, reach);
    this.metroOffset.set(mine.ms, false);
    this.metroOffset.disabled = !has;
    $("metroFirst").disabled = !has || !live;
    $("metroReset").disabled = !has || (!mine.ms && mine.bar == null && mine.per == null && mine.half == null);
    $("metroHalf").checked = has && this.beats.halfOn(t); $("metroHalf").disabled = !has;
    const grid = has ? this.beats.gridOf(t) : null, per = grid ? grid.beatsPerBar : 4;
    $("meterValue").textContent = `${per}/4`;
    for (const id of ["meterDown", "meterUp", "barPrev", "barNext"]) $(id).disabled = !has;
    $("meterDown").disabled = !has || per <= 2; $("meterUp").disabled = !has || per >= 12;
    this.renderBarInfo();
    $("rmBeatNote").textContent = !has ? (this.beats.noBpm(t) ? "No beat was detected for this song. Enter a BPM under “Adjust BPM” first" : "Measuring this song’s beat…")
      : live ? "" : "While this song is playing, you can use “Set Downbeat Here” and adjust while listening to the metronome";
    $("rmBeatNote").hidden = !$("rmBeatNote").textContent;
    $("rmBeatMetro").setAttribute("aria-pressed", String(this.settings.metro && live));
  }
  /** the small text in the first-beat row: while this song plays, "now on beat n" (following the playback position, refreshed every 0.2 s while this page is open) */
  renderBarInfo() {
    const t = this.beatTrack();
    if (!t || $("rmBeat").hidden) return;
    const grid = t.bpm > 0 ? this.beats.gridOf(t) : null, per = grid ? grid.beatsPerBar : 4;
    const at = grid && grid.barOffset != null && t === this.loader.current ? beatPhase(grid, this.metro.position() ?? this.player.position, this.beats.offsetOf(t) / 1000) : null;
    $("barInfo").textContent = !grid ? "" : grid.barOffset == null ? "Not set. Use the arrows to choose the downbeat." : at ? `Now on beat ${((((at.beat - grid.barOffset) % per) + per) % per) + 1}` : "";
  }
  renderMetro() {
    const has = !!this.loader.current && this.loader.current.bpm > 0;
    this.renderBeat();                                           // refresh as well if the menu is open on the "Adjust Beat" page
    $("metroName").textContent = this.settings.metro ? "On" : "Off";
    // the metronome clicks at the BPM actually being played (after tempo change and sync), not the measured number
    const eff = has ? effectiveBpm(this.loader.current, this.settings) : null;
    $("metroInfo").textContent = !this.loader.current ? "The metronome follows the beat of the song being played" : has ? `Now ${this.nowBar.fmt1(eff)} beats per minute${Math.abs(eff - this.loader.current.bpm) > 0.05 ? ` (originally ${this.nowBar.fmt1(this.loader.current.bpm)})` : ""}`
      : this.beats.noBpm(this.loader.current) ? "No beat detected for this song" : "Measuring this song’s beat…";
    this.nowBar.updateBpmBadge();                                       // time signature changed: the small text under the BPM changes with it
  }
  /** the "Adjust Beat" page opened: draw it, then update "now on beat n" every 200 ms */
  startBeatInfo() { this.stopBeatInfo(); this.renderBeat(); this.beatTimer = setInterval(this.renderBarInfo, 200); }
  stopBeatInfo() { clearInterval(this.beatTimer); this.beatTimer = 0; }
  /** set the metronome volume slider from the settings */
  renderVolume() { this.metroVol.set(this.settings.metroVol, false); }
}

BeatPanel.uses = ["beats","loader","nowBar","playback","rowMenu","shell","trackList"];
BeatPanel.shares = ["metro","player","settings"];
