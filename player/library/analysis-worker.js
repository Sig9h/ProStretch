// analysis-worker.js — measures a song's BPM and loudness in a Worker (algorithms in analysis/)
//   main thread → { id, channels: [Float32Array...], sampleRate, options: { halfBeat (check whether the grid is half a beat off, the "Half-beat fix" setting), octave (decide whether a slow result should double, "Double-tempo fix") } }
//   Worker → { id, result: { bpm, anchor, beatsPerBar, barOffset, halfShift, beats, energy, lufs, duration } }; on error { id, error }
//   energy = how "energetic" the song is (0..1); the flowing wave's motion follows it
//   anchor = the time of the first beat; barOffset = which beat is the first of the bar (null if not detected); for the metronome
//   halfShift = the half-beat fix moved the grid by half a beat (marked "off-beat" in the list)
//   beats = the time of every beat in tracks whose tempo drifts (null for constant tempo)
// Only BPM: no sections, key, vocals or other heavy analysis, a few seconds per song on a phone.
import { detectBeatgrid, onsetEnvelope } from "../../analysis/beat-detect.js";
import { energyFromFlux, mapIsSmooth, releaseBuffers } from "../core.js";
import { measureLoudness } from "../../analysis/loudness.js";

function beatMap(grid, sampleRate) {
  if (!grid || !grid.beats || grid.beats.length < 32) return null;
  const sec = Array.from(grid.beats, (b) => Math.round((b / sampleRate) * 10000) / 10000);
  return mapIsSmooth(sec, grid.anchor / sampleRate, grid.bpm) ? sec : null;
}

self.onmessage = (e) => {
  const { id, channels, sampleRate, options } = e.data || {};
  try {
    // the onset envelope is computed once: beat detection uses it, and "how energetic is this song" comes from it too (the song's average onset strength, see energyFromFlux in core.js)
    const env = onsetEnvelope(channels, sampleRate);
    const grid = env ? detectBeatgrid(channels, sampleRate, { meter: true, envelope: env, halfBeat: !!(options && options.halfBeat), octave: !!(options && options.octave) }) : null;       // meter: also listen for 3 / 5 / 7 beats per bar (for the metronome's accents)
    let flux = null;
    if (env && env.onset.length) {
      let s = 0; for (let i = 0; i < env.onset.length; i++) s += env.onset[i];
      // the per-frame change is proportional to the frame length (48 kHz songs have slightly shorter frames and smaller numbers): normalise to the frame rate of a 44.1 kHz song (86.13 frames a second)
      flux = (s / env.onset.length) * (env.frameRate / 86.13);
    }
    // A mono song plays from both speakers, so it is measured as two equal channels (3 dB above one channel). Some decoding paths hand mono over as one channel
    // and others as two copies: counted this way the same song measures the same on every path
    const loud = measureLoudness(channels.length === 1 ? [channels[0], channels[0]] : channels, sampleRate, null);
    const r = (x, d = 2) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null);
    self.postMessage({ id, result: {
      bpm: grid ? r(grid.bpm) : null,
      anchor: grid ? r(grid.anchor / sampleRate, 4) : null, beatsPerBar: grid ? grid.beatsPerBar || 4 : 4, barOffset: grid && grid.barOffset != null ? grid.barOffset : null,
      halfShift: !!(grid && grid.halfShift),                 // the half-beat fix moved the grid by half a beat (marked in the UI)
      // tracks whose tempo drifts: the time of every beat (the metronome and the waveform's beat marks follow it; null for constant tempo, which uses the straight grid)
      //   only tables whose deviation changes gradually are kept: a sudden jump of half or one beat means it lost track, and such songs still use the straight grid (see mapIsSmooth in core.js)
      beats: beatMap(grid, sampleRate),
      energy: energyFromFlux(flux),
      lufs: r(loud.integrated, 1), duration: r(channels[0].length / sampleRate, 1),
    } });
  } catch (err) { self.postMessage({ id, error: String((err && err.message) || err) }); }
  // This song is done: free the memory of the two channels sent in (80 MB for a 7½-minute song) right away instead of waiting for this thread's garbage collection;
  // otherwise, with hundreds of songs of a folder queued for analysis, they would pile up one after another
  releaseBuffers(channels);
};
