// beat-detect.js — estimate a constant-tempo beat grid for a whole track: { bpm, anchor, confidence }
//
// Uses no browser APIs; runs on the main thread, in a Worker or in Node (about 0.2 s for a 3-minute track). Steps:
//   1. Onset envelope: mix to mono, downsample to about 12 kHz, STFT (85 ms window, 10.7 ms hop),
//      sum the positive per-bin increments of the log-compressed magnitude spectrum (spectral flux), then subtract a 0.4 s moving average.
//      A second envelope looks only below 200 Hz (kick, bass).
//   2. Coarse bpm: autocorrelation of the full-band envelope; within minBpm..maxBpm find the period that "correlates at lags of one, two, three and four beats",
//      times a prior centred on 120 bpm (prefers the common tempo when two candidates differ by 2×; a Gaussian on a log-tempo axis, the tempo weighting of
//      D. P. W. Ellis, "Beat Tracking by Dynamic Programming", Journal of New Music Research 36(1), 2007).
//   2b. When a 1.5× ambiguity is unclear, look at bars: when the smallest notes (say a running eighth-note arpeggio) make sense in groups of two or of three,
//      the scoring above cannot tell (155 and 103 score almost the same and the prior prefers 103). The true beat should divide "how often the music repeats":
//      check which candidate repeats clearly more strongly at lags of 3, 4 and 5 beats (a 5/4 track repeats at 5 beats); switch if one does.
//      Only switches when the two comb scores are within 10% and the bar repetition is clearly stronger; ordinary 4/4 tracks never get here.
//   2c. Metre (optional, meter: true): after refinement (step 3), if repetition at 3, 5 or 7 beats per bar (lags of one and two bars) is clearly stronger than at 4,
//      report 3 / 5 / 7 beats per bar.
//   3. Fine bpm: search near the coarse value for the period that maximises the in-phase energy of the whole track's onsets at the beat frequency and its 2nd and 4th harmonics
//      (see refinePeriod). Rounded when within 0.02 of an integer bpm (most electronic music uses integer bpm).
//   4. Phase (coarse): the whole track's beat-frequency component gives roughly where the first beat is. Arrangements with a lot of off-beat bass pull it off by tens to hundreds of ms,
//      so it is only used when step 5 finds no clear onset.
//   5. Phase (fine): energy envelopes of a few bands (zero-phase filtering, no added delay) folded by the beat and averaged over hundreds of beats give the shape of "the average beat";
//      the point where all three bands rise most steeply is the beat, then the half-height point of the high-band energy places it to the millisecond (see foldedOnset).
//   5b. Half-beat check (optional, halfBeat: true, off by default): if there are sections with "a kick on every beat" and all those kicks fall exactly between two grid beats (and no section has them on the beats),
//      shift the grid by half a beat (tracks with a 3-3-2 syncopation have an off-beat drum as heavy as the on-beat one, and the previous step picks wrong; see halfBeatKick).
//   6. First beat of the bar: three cues vote together: timbre change, harmony change, and kick / snare placement (see detectBarOffset).
//   7. When a 2× ambiguity is unclear (strong kicks on the half beats too), give another candidate as alternative instead of changing it.
//   8. Tracks with a changing tempo (live bands): follow beat by beat and return a per-beat grid, beats (see beatmap.js).
//   9. Double-tempo (optional, octave: true): for results below 110, a small learned model decides whether to double (see tempo-octave.js);
//      if it does, and twice the result is no faster than maxDoubled, the whole process runs once more with the tempo range limited to around twice the result.
// Tracks whose tempo changes (live playing, speeding up / slowing down) get a per-beat grid in step 8; the straight grid is still "the best single line for the whole track".
// 2× (87 or 174) cannot be told apart reliably from the signal: step 7 only flags the uncertain ones (alternative); the UI can offer "×2 / ÷2" for a manual fix, which the caller saves.
import { FastFFT } from "../engine/fft.js?v=1";
import { trackBeats } from "./beatmap.js";
import { BeatGrid } from "./beatgrid.js";
import { octaveFeatures, octaveDecision, octaveSpectral } from "./tempo-octave.js";

const TARGET_RATE = 12000;            // sample rate after downsampling (onset detection needs no higher frequencies)
const FRAME_SECONDS = 0.085;
export const BAND_COUNT = 24;          // bands for onsetEnvelope: number of log-spaced bands between 50 Hz and 5 kHz
const REFINE_RANGE = 0.008;           // step 3 searches within ±0.8% of the coarse period
const HARMONICS = [1, 2, 4];
const PRIOR_CENTER_BPM = 120, PRIOR_OCTAVES = 0.8;
const INTEGER_SNAP_BPM = 0.02;
// 2b: the other candidate's (1.5× apart) comb score must be at least this fraction of the current one to be considered; its bar repetition must be at least this strong and at least this many times the current one's to switch
const SESQUI_COMB = 0.9, SESQUI_BAR_MIN = 0.3, SESQUI_BAR_RATIO = 1.12;
// 2c: repetition at 3 / 5 beats must be at least this strong and at least this many times that at 4 beats to rule out 4 beats per bar
const METER_MIN = 0.3, METER_RATIO = 1.15;
const LOW_BAND_HZ = 200;
const LOW_BAND_MIN_STRENGTH = 0.15;   // the low band's onsets must be at least this concentrated on the beat to be used
const FLUX_BIAS_SECONDS = 0.020;      // step 4's systematic offset (calibrated on synthetic drums), only used when step 5 is not
const FOLD_BIN_SECONDS = 0.0005;
const FOLD_HIGHPASS_HZ = 300;
const BAND_VOTE_FLOOR = 1e-3;         // step 5: bands with energy below this fraction of the strongest (−30 dB) get proportionally fewer votes
const ONSET_FRACTION = 0.5;           // step 5: the beat is where the energy rises to this fraction of "noise floor → peak"

/**
 * @param {Float32Array[]} channels one array per channel
 * @param {number} sampleRate
 * @param {object} [o] minBpm / maxBpm: search range (default 70..180); maxDoubled: the fastest tempo a doubling may propose, as alternative (step 7) or as the range step 9 runs again in; beatsPerBar: what to report when the metre is not judged, or is judged to be nothing else;
 *          envelope: an already computed onsetEnvelope (same track, saves one computation); meter / halfBeat / octave: the optional steps 2c / 5b / 9
 * @returns {{bpm, anchor, confidence, reliable, beatsPerBar, barOffset, barConfidence, barStart, alternative, octaveFrom, halfBeatLow, halfShift, beats, drift}|null}
 *          reliable: false when no constant beat runs through the track (see RELIABLE_MIN); barStart: the beat where the music starts after a quiet opening, null if there is none (see musicStartBeat);
 *          alternative: the other tempo of an unclear 2× pair (step 7), null when clear; after step 9 doubled, it is the tempo measured first, which octaveFrom (only present then) also holds;
 *          halfBeatLow: step 7's ratio (see halfBeatRatio); halfShift: step 5b moved the grid by half a beat;
 *          beats: per-beat grid for tracks with a changing tempo (the position of every beat, beats[k] = beat k), null for constant tempo; drift: the most it deviates from the straight grid (seconds)
 *          anchor is the sample of the first beat (original sample rate, beat 0); confidence 0..1 (how concentrated onsets are on the beats; below 0.1 is basically
 *          material without rhythm); barOffset: beats ≡ barOffset (mod beatsPerBar) are the first beat of a bar (null when it cannot be guessed),
 *          barConfidence: see detectBarOffset. Returns null when too short or completely silent
 */
export function detectBeatgrid(channels, sampleRate, { minBpm = 70, maxBpm = 180, maxDoubled = 200, beatsPerBar = 4, envelope = null, meter = false, halfBeat = false, octave = false } = {}) {
  const givenBeatsPerBar = beatsPerBar;        // step 2c overwrites beatsPerBar with what it hears; step 9's second run starts from what the caller gave
  const env = envelope || onsetEnvelope(channels, sampleRate);
  if (!env) return null;
  const { onset, low, frameRate, hop, frame, decimation, mono, monoRate } = env;
  if (onset.length < frameRate * 8) return null;

  // ---- 2. coarse: autocorrelation + comb score + prior
  const acf = autocorrelation(onset, Math.min(Math.ceil((frameRate * 60 / minBpm) * (meter ? 14 : 5)) + 2, onset.length - 1));
  const at = (lag) => { const i = Math.floor(lag), u = lag - i; return i + 1 < acf.length ? acf[i] * (1 - u) + acf[i + 1] * u : 0; };
  const comb = (bpm) => { const period = (frameRate * 60) / bpm; let s = 0; for (let k = 1; k <= 4; k++) s += at(k * period); return s; };
  let best = -Infinity, bestBpm = 0;
  for (let bpm = minBpm; bpm <= maxBpm + 1e-9; bpm += 0.05) {
    const score = comb(bpm) * Math.exp(-0.5 * (Math.log2(bpm / PRIOR_CENTER_BPM) / PRIOR_OCTAVES) ** 2);
    if (score > best) { best = score; bestBpm = bpm; }
  }
  if (!(best > 0)) return null;
  // ---- 2b. unclear 1.5× ambiguity: see which candidate repeats clearly more strongly at bar lengths (3 / 4 / 5 beats)
  {
    const barOf = (bpm) => { const period = (frameRate * 60) / bpm; let v = -Infinity; for (const m of [3, 4, 5]) v = Math.max(v, at(m * period)); return v / acf[0]; };
    let mine = { bpm: bestBpm, comb: comb(bestBpm), bar: barOf(bestBpm) };
    for (const ratio of [1.5, 2 / 3]) {
      const center = bestBpm * ratio;
      if (center < minBpm || center > maxBpm) continue;
      let other = { bpm: 0, comb: -Infinity };
      for (let bpm = center * 0.98; bpm <= center * 1.02; bpm += 0.05) { const c = comb(bpm); if (c > other.comb) other = { bpm, comb: c }; }
      if (other.comb < mine.comb * SESQUI_COMB) continue;
      other.bar = barOf(other.bpm);
      if (other.bar >= SESQUI_BAR_MIN && other.bar >= mine.bar * SESQUI_BAR_RATIO) mine = other;
    }
    bestBpm = mine.bpm;
  }

  // ---- 3. fine: the period that maximises the coherent energy at the beat frequency (and its 2nd, 4th harmonics) over the whole track
  let period = refinePeriod(onset, (frameRate * 60) / bestBpm);
  let bpm = (frameRate * 60) / period;
  if (Math.abs(bpm - Math.round(bpm)) < INTEGER_SNAP_BPM) { bpm = Math.round(bpm); period = (frameRate * 60) / bpm; }
  if (!(bpm >= minBpm * 0.9 && bpm <= maxBpm * 1.1)) return null;
  // ---- 2c. metre: if repetition at 3 or 5 beats is clearly stronger than at 4 (waltz, 5/4), it is not 4 beats per bar
  //       it must repeat well at lags of both "one bar" and "two bars" (with one bar only, 4/4 tracks with dotted rhythms are often mistaken for 3)
  if (meter) {
    const rep = (m) => [at(m * period) / acf[0], at(2 * m * period) / acf[0]];
    const four = rep(4);
    let top = (four[0] + four[1]) * METER_RATIO, pick = beatsPerBar;
    for (const m of [3, 5, 7]) { const [one, two] = rep(m); if (one >= METER_MIN && two >= METER_MIN && one + two > top) { top = one + two; pick = m; } }
    beatsPerBar = pick;
  }

  // ---- 4. phase: the whole track's beat-frequency component
  const lowZ = resonate(low, period, 0, low.length), fullZ = resonate(onset, period, 0, onset.length);
  const lowStrong = strength(lowZ) >= LOW_BAND_MIN_STRENGTH;
  const z = lowStrong ? lowZ : fullZ;
  const phaseFrames = mod((-Math.atan2(z.im, z.re) * period) / (2 * Math.PI), period);
  const beatLength = (60 * sampleRate) / bpm;
  // the increment at frame f reflects the change around the window centre; then subtract the calibrated systematic offset
  let anchor = (phaseFrames * hop + frame / 2) * decimation + FLUX_BIAS_SECONDS * sampleRate;

  // ---- 5. anchor refinement: the high-band energy envelope folded by the beat
  const refined = foldedOnset(mono, monoRate, (60 * monoRate) / bpm, anchor / decimation);
  if (refined !== null) anchor = refined * decimation;
  anchor = mod(anchor, beatLength);
  // ---- 5b. half a beat off: some tracks (3-3-2 syncopation, moombahton, dembow) have an off-beat drum as heavy as the on-beat one, and step 5 picks the off-beat group.
  //         Such tracks give themselves away if any section has "a kick on every beat": all of that section's kicks fall exactly between two beats of the current grid (see halfBeatKick)
  //         optional (halfBeat: true): the thresholds were set on one library without labelled data, so it is off by default
  const halfShift = !!(halfBeat && halfBeatKick(env, bpm, anchor, sampleRate));        // can be marked in the UI: this track was shifted by half a beat
  if (halfShift) anchor = mod(anchor + beatLength / 2, beatLength);
  // ---- 7. unclear 2× ambiguity: kicks on the half beats as strong as on the beats (drum & bass on an 87 grid, heavily syncopated hip-hop).
  //       The sound alone cannot settle this (calling the former 174 and the latter 87 / 95 is genre convention), so nothing is changed; it is flagged with another candidate
  const halfLow = halfBeatRatio(env.low, env, bpm, anchor, sampleRate);
  const alternative = halfLow >= OCTAVE_AMBIGUOUS && bpm * 2 <= maxDoubled ? bpm * 2 : null;
  // ---- 8. tracks with a changing tempo: follow beat by beat (see beatmap.js); constant-tempo tracks have beats = null
  const map = trackBeats(env, { bpm, anchor }, sampleRate);
  const beats = map.variable ? Array.from(map.beats) : null;
  // ---- 9. double-tempo (optional, octave: true): for slow results (87, 90…), a small model learned from labelled electronic music decides whether to double
  //       (the kind of drum & bass measured at half speed). Only doubles when confident: limit the tempo range to around twice and run the whole process again. See tempo-octave.js
  if (octave) {
    const d = octaveDecision(octaveFeatures(env, bpm, anchor, sampleRate), bpm, octaveSpectral(env));
    if (d.factor !== 1 && bpm * d.factor <= maxDoubled) {
      const again = detectBeatgrid(channels, sampleRate, { minBpm: bpm * d.factor * 0.97, maxBpm: bpm * d.factor * 1.03, maxDoubled, beatsPerBar: givenBeatsPerBar, envelope: env, meter, halfBeat, octave: false });
      if (again) return { ...again, alternative: bpm, octaveFrom: bpm };       // alternative = the originally measured tempo (so "÷ 2" in the UI can go back)
    }
  }
  const bars = detectBarOffset(env, bpm, anchor, sampleRate, beatsPerBar, beats);
  return { bpm, anchor, confidence: strength(z), reliable: strength(z) >= RELIABLE_MIN, beatsPerBar, barOffset: bars ? bars.offset : null, barConfidence: bars ? bars.confidence : 0, barStart: bars ? bars.start : null,
           alternative, halfBeatLow: Math.round(halfLow * 100) / 100, halfShift, beats, drift: Math.round(map.drift * 1000) / 1000 };
}

/**
 * Step 6: the first beat of the bar. Cut the track into beats along the grid and see which "beat number mod 4" the three cues favour:
 *   timbre change   how much this beat's average spectrum (BAND_COUNT bands) differs from the previous beat; new instruments and bass notes mostly enter on beat one;
 *   harmony change  how much this beat's pitch-class distribution (chroma) differs from the previous beat; chords mostly change on beat one;
 *   kick / snare    a kick on the beat (low-frequency onset) minus a snare on it (onset in SNARE_BANDS, about 730 Hz – 2.3 kHz);
 *                   pop and hip-hop put kicks on 1 and 3 and snares on 2 and 4; with timbre change alone, hip-hop often lands on beat four (the snare beat changes most).
 * Each cue gives a t statistic per phase (how many standard errors this phase's mean is above the overall mean, capped at ±8 so no single cue dominates),
 * and the phase with the largest sum of the three is beat one. Returns { offset, confidence }: confidence is how far first place leads second (< 2 is basically a guess).
 * Returns null when the track has too few bars.
 */
export function detectBarOffset(env, bpm, anchor, sampleRate, beatsPerBar = 4, beatMap = null) {
  const cues = barCues(env, bpm, anchor, sampleRate, beatsPerBar, beatMap);
  if (!cues) return null;
  const total = new Float64Array(beatsPerBar);
  for (const [name, t] of Object.entries(cues)) for (let o = 0; o < beatsPerBar; o++) total[o] += BAR_WEIGHTS[name] * Math.max(-T_CAP, Math.min(T_CAP, t[o]));
  // Fourth cue: where the music starts. The beat where a track properly starts after a stretch of silence (or something very quiet) at the beginning
  // is almost always the first beat of a bar. It only adds a fixed score: it decides when the other cues are unsure (first place barely ahead of second),
  // and cannot overturn them when they are confident (so tracks starting on an upbeat are not pulled off).
  const start = musicStartBeat(env, bpm, anchor, sampleRate, beatMap);
  if (start !== null) total[((start % beatsPerBar) + beatsPerBar) % beatsPerBar] += START_BONUS;
  const order = Array.from(total, (v, o) => o).sort((a, b) => total[b] - total[a]);
  return { offset: order[0], confidence: total[order[0]] - total[order[1]], start };
}

/**
 * The beat where the music starts: loudness (RMS) per beat; the first beat where "this beat and the next both reach START_LEVEL of the track's median".
 * Only counts when the start really has a quiet stretch (at least half a beat, at most START_MAX_BEATS beats):
 * for a track that is loud from the first moment, where the first grid point falls means nothing; a long fade-in that rises slowly does not count either.
 * Returns the beat number (in the grid's numbering), or null when it does not apply.
 */
function musicStartBeat(env, bpm, anchor, sampleRate, beatMap = null) {
  const { mono, monoRate, length } = env;
  if (!mono || !monoRate) return null;
  const grid = new BeatGrid(bpm, anchor, sampleRate, { beats: beatMap });
  const first = Math.floor(grid.beatAt(0)), last = Math.floor(grid.beatAt(length)) - 1;
  if (last - first < 16) return null;
  const scale = monoRate / sampleRate, level = new Float64Array(last - first + 1);
  for (let b = first; b <= last; b++) {
    const from = Math.max(0, Math.round(grid.positionOf(b) * scale)), to = Math.min(mono.length, Math.round(grid.positionOf(b + 1) * scale));
    let s = 0; for (let i = from; i < to; i++) s += mono[i] * mono[i];
    level[b - first] = to > from ? Math.sqrt(s / (to - from)) : 0;
  }
  const sorted = Float64Array.from(level).sort(), median = sorted[sorted.length >> 1];
  if (!(median > 0)) return null;
  const need = median * START_LEVEL;
  let k = 0;
  while (k < level.length - 1 && !(level[k] >= need && level[k + 1] >= need)) k++;
  if (k >= level.length - 1 || k > START_MAX_BEATS) return null;
  // the start must really have been quiet: the beat before the real start is below half the threshold; sound from second 0 does not count
  const quietBefore = k > 0 ? level[k - 1] < need * 0.5 : grid.positionOf(first) / sampleRate < -0.5 * (60 / bpm);
  if (!quietBefore) return null;
  // the sound in this beat must start near the beat (not come in late in the second half): the first half is not much quieter than the whole beat
  const from = Math.max(0, Math.round(grid.positionOf(first + k) * scale)), mid = Math.min(mono.length, Math.round(grid.positionOf(first + k + 0.5) * scale));
  let h = 0; for (let i = from; i < mid; i++) h += mono[i] * mono[i];
  if (mid > from && Math.sqrt(h / (mid - from)) < need * 0.5) return null;
  return first + k;
}
/**
 * The three first-beat cues, each giving a t value per "beat number mod beatsPerBar" (larger = more like the first beat):
 * { timbre, harmony, drums }, each an array of length beatsPerBar. Returns null when the track is too short (under 8 bars).
 */
function barCues(env, bpm, anchor, sampleRate, beatsPerBar = 4, beatMap = null) {
  const { bands, chroma, low, hop, frame, decimation, length } = env, frames = bands.length / BAND_COUNT;
  const grid = new BeatGrid(bpm, anchor, sampleRate, { beats: beatMap });     // beat lengths vary on a per-beat grid
  const beats = Math.floor(grid.beatAt(length));
  if (beats < beatsPerBar * 8) return null;
  const spectra = new Float64Array(beats * BAND_COUNT), pitch = new Float64Array(beats * 12), counts = new Float64Array(beats);
  const centerOf = (f) => (f * hop + frame / 2) * decimation;
  for (let f = 0; f < frames; f++) {
    const b = Math.floor(grid.beatAt(centerOf(f)));
    if (b < 0 || b >= beats) continue;
    for (let k = 0; k < BAND_COUNT; k++) spectra[b * BAND_COUNT + k] += bands[f * BAND_COUNT + k];
    if (chroma) for (let k = 0; k < 12; k++) pitch[b * 12 + k] += chroma[f * 12 + k];
    counts[b]++;
  }
  // kick / snare on the beat: the maximum log-magnitude increase of the low-band onset and of the snare band (band SNARE_BANDS) within ±30 ms of the beat
  const reach = Math.max(1, Math.round((0.03 * sampleRate) / decimation / hop));
  const frameAt = (sample) => Math.round((sample / decimation - frame / 2) / hop);
  const snareFlux = (f) => { let s = 0; for (const k of SNARE_BANDS) { const d = bands[f * BAND_COUNT + k] - bands[(f - 1) * BAND_COUNT + k]; if (d > 0) s += d; } return s; };
  const kick = new Float64Array(beats), snare = new Float64Array(beats);
  for (let b = 0; b < beats; b++) {
    const c = frameAt(grid.positionOf(b));
    for (let f = Math.max(1, c - reach); f <= Math.min(frames - 1, c + reach); f++) { kick[b] = Math.max(kick[b], low[f]); snare[b] = Math.max(snare[b], snareFlux(f)); }
  }
  const meanOf = (a) => a.reduce((x, y) => x + y, 0) / a.length || 1;
  const kickMean = meanOf(kick), snareMean = meanOf(snare);
  const cues = { timbre: [], harmony: [], drums: [] };
  for (let b = 1; b < beats; b++) {
    if (!counts[b] || !counts[b - 1]) continue;
    let d = 0, h = 0, ta = 0, tb = 0;
    for (let k = 0; k < BAND_COUNT; k++) d += Math.abs(spectra[b * BAND_COUNT + k] / counts[b] - spectra[(b - 1) * BAND_COUNT + k] / counts[b - 1]);
    for (let k = 0; k < 12; k++) { ta += pitch[b * 12 + k]; tb += pitch[(b - 1) * 12 + k]; }
    if (ta > 0 && tb > 0) for (let k = 0; k < 12; k++) h += Math.abs(pitch[b * 12 + k] / ta - pitch[(b - 1) * 12 + k] / tb);
    cues.timbre.push({ b, v: d }); cues.harmony.push({ b, v: h });
  }
  for (let b = 0; b < beats; b++) cues.drums.push({ b, v: kick[b] / kickMean - snare[b] / snareMean });
  return Object.fromEntries(Object.entries(cues).map(([name, list]) => [name, Array.from(phaseT(list, beatsPerBar))]));
}
/**
 * Is the grid half a beat off: cut the track into 16-beat sections and compare low-frequency onsets "on the beat" with "exactly between two beats" in each.
 *   · at least HALF_KICK_WINDOWS sections where "between ≥ 3× on the beat", and not a single section the other way round (on the beat ≥ 3× between);
 *     in tracks with a correct grid, the kick-only sections (intros, breaks) always contain a section "dominated by on-beat kicks"; no exception was found in measurements;
 *   · in those sections the hit between the beats must also "look like a kick": energy below 100 Hz rises suddenly there and then decays, with the first half of the beat mostly empty.
 *     Off-beat bass (bouncy dance styles) is different: it rises and then holds until it is cut at the next beat; that does not count and the grid is correct.
 * Only when both hold is the grid considered half a beat off.
 */
function halfBeatKick(env, bpm, anchor, sampleRate) {
  const { low, lowPower, hop, frame, decimation, length } = env;
  if (!lowPower) return false;
  const beat = (60 * sampleRate) / bpm, reach = Math.max(1, Math.round((0.03 * sampleRate) / decimation / hop));
  const frameAt = (sample) => Math.round((sample / decimation - frame / 2) / hop);
  const peak = (pos) => { const c = frameAt(pos); let m = 0; for (let f = Math.max(0, c - reach); f <= Math.min(low.length - 1, c + reach); f++) if (low[f] > m) m = low[f]; return m; };
  let mean = 0; for (let f = 0; f < low.length; f++) mean += low[f]; mean /= low.length;
  if (!(mean > 0)) return false;
  const beats = Math.floor((length - anchor) / beat) - 1, BINS = 24, profile = new Float64Array(BINS), count = new Float64Array(BINS);
  let offPure = 0, onPure = 0;
  for (let k0 = 0; k0 + HALF_KICK_SPAN <= beats; k0 += HALF_KICK_SPAN) {
    let on = 0, off = 0;
    for (let k = k0; k < k0 + HALF_KICK_SPAN; k++) { on += peak(anchor + k * beat); off += peak(anchor + (k + 0.5) * beat); }
    if (Math.max(on, off) < 1.5 * mean * HALF_KICK_SPAN) continue;        // little low-frequency activity in this section
    if (on >= HALF_KICK_RATIO * off) onPure++;
    if (off < HALF_KICK_RATIO * on) continue;
    offPure++;
    // how the energy below 100 Hz is distributed within a beat in this section
    for (let f = Math.max(0, frameAt(anchor + k0 * beat)), end = Math.min(lowPower.length, frameAt(anchor + (k0 + HALF_KICK_SPAN) * beat)); f < end; f++) {
      const b = Math.floor(mod(((f * hop + frame / 2) * decimation - anchor) / beat, 1) * BINS);
      profile[b] += lowPower[f]; count[b]++;
    }
  }
  if (offPure < HALF_KICK_WINDOWS || onPure > 0) return false;
  let top = 0, first = 0, second = 0, plateau = 0;
  for (let b = 0; b < BINS; b++) { profile[b] = count[b] ? profile[b] / count[b] : 0; if (profile[b] > top) top = profile[b]; }
  for (let b = 0; b < BINS / 2; b++) first += profile[b];
  for (let b = BINS / 2; b < BINS; b++) { second += profile[b]; if (profile[b] >= 0.7 * top) plateau++; }
  // the first half of the beat is mostly empty; the hit in the second half rises and decays (slots holding up high are no more than 60%)
  return first <= 0.5 * second && plateau <= 0.6 * (BINS / 2);
}

/**
 * Step 7: strength of series (per-frame onsets, here the low-band one) on the half beat / on the beat (the whole track folded by the beat into 16 slots, peak near each).
 * On real songs: house, trance, pop 0.2–0.4; drum & bass on an 87 grid 1.2–2.3; heavily syncopated hip-hop up to 1.7.
 */
function halfBeatRatio(onset, env, bpm, anchor, sampleRate) {
  const { hop, frame, decimation } = env, beatLength = (60 * sampleRate) / bpm, bins = 16, fold = new Float64Array(bins), cnt = new Float64Array(bins);
  for (let f = 0; f < onset.length; f++) {
    const t = (f * hop + frame / 2) * decimation - anchor; if (t < 0) continue;
    const k = Math.floor(mod(t / beatLength, 1) * bins); fold[k] += onset[f]; cnt[k]++;
  }
  const at = (k) => { k = mod(k, bins); return cnt[k] ? fold[k] / cnt[k] : 0; };
  const around = (c) => Math.max(at(c - 1), at(c), at(c + 1));
  const on = around(0);
  return on > 0 ? around(bins / 2) / on : 0;
}
const OCTAVE_AMBIGUOUS = 1.0;
const SNARE_BANDS = [14, 15, 16, 17, 18, 19];   // about 730 Hz – 2.3 kHz (50 Hz – 5 kHz split logarithmically into BAND_COUNT = 24 bands). tempo-octave.js reads the same bands by the same numbers
const T_CAP = 8;
// Is the beat reliable: if the whole track's beat-frequency strength (confidence) is below this, no constant beat runs through the track (orchestral music, free tempo,
// tracks that keep changing tempo); the measured BPM is then often 2/3 or 4/3 of the real tempo, and the grid cannot be used for beat alignment.
// Set on 60 tracks whose beats were labelled offline by the teacher model All-In-One (Kim & Nam, WASPAA 2023; https://github.com/mir-aidj/all-in-one):
// the 4 tracks with badly wrong grids are all below 0.015; the lowest with a correct grid is 0.025
const RELIABLE_MIN = 0.02;
const HALF_KICK_SPAN = 16, HALF_KICK_RATIO = 3, HALF_KICK_WINDOWS = 3;      // 5b: beats per section; how many times one side must be over the other to "dominate"; minimum number of sections
const START_BONUS = 2.5;               // score added to the beat number where "the music starts" (it decides when the other cues' first place leads by less than this)
const START_LEVEL = 0.3, START_MAX_BEATS = 64;      // what fraction of the track's median loudness counts as "started"; how many beats to search at most
const BAR_WEIGHTS = { timbre: 0.9, harmony: 1.5, drums: 0.6 };   // weights of the three cues (each cue's t value is first capped at ±T_CAP). Learned on 47 tracks with downbeats labelled by the same teacher model (ratio 0.3 : 0.5 : 0.2); one more correct on another 61 tracks too
/** how many standard errors each phase's (beat number mod n) mean is above the overall mean */
function phaseT(list, n) {
  const sum = new Float64Array(n), cnt = new Float64Array(n);
  let all = 0, allSq = 0;
  for (const { b, v } of list) { sum[b % n] += v; cnt[b % n]++; all += v; allSq += v * v; }
  const N = list.length || 1, mean = all / N, sd = Math.sqrt(Math.max(1e-12, allSq / N - mean * mean));
  return Array.from(sum, (s, o) => (cnt[o] ? (s / cnt[o] - mean) / (sd / Math.sqrt(cnt[o])) : 0));
}

const mod = (x, m) => ((x % m) + m) % m;
const strength = (z) => (z.total > 0 ? Math.hypot(z.re, z.im) / z.total : 0);

/**
 * Onset envelope. Returns onset (full band, one value per frame), low (only below LOW_BAND_HZ), lowPower (power below 100 Hz, time-domain filtered),
 * bands / chroma (per-frame band log magnitudes, pitch-class distribution), frameRate (frames / s),
 * hop / frame (hop and window after downsampling), decimation (downsampling factor), mono / monoRate (the downsampled mono signal)
 */
export function onsetEnvelope(channels, sampleRate) {
  const length = channels[0].length, D = Math.max(1, Math.round(sampleRate / TARGET_RATE)), fs = sampleRate / D;
  const n = Math.floor(length / D);
  // mono + block-average downsampling (a rough low-pass, good enough for onset detection)
  const x = new Float32Array(n), gain = 1 / (D * channels.length);
  for (const ch of channels) for (let i = 0, j = 0; i < n; i++) { let s = 0; for (let k = 0; k < D; k++) s += ch[j++]; x[i] += s * gain; }

  let F = 256; while (F < FRAME_SECONDS * fs * 0.98) F *= 2;
  if (n < 4 * F) return null;
  const H = F / 8, frames = Math.floor((n - F) / H) + 1, bins = F / 2;
  const fft = new FastFFT(F), win = new Float32Array(F), buf = new Float64Array(F), spec = new Float64Array(F);
  for (let i = 0; i < F; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / F);
  // weights fall with frequency: onsets are mainly about drums; hiss from cymbals should not dominate
  const weight = new Float32Array(bins);
  for (let b = 1; b < bins; b++) weight[b] = 1 / (1 + (b * fs) / F / 2000);
  const lowBins = Math.max(2, Math.round((LOW_BAND_HZ * F) / fs));
  const prev = new Float32Array(bins), onset = new Float32Array(frames), lowOnset = new Float32Array(frames), lowPower = new Float32Array(frames);
  // also record each frame's average log magnitude in BAND_COUNT log-spaced bands (50 Hz – 5 kHz): used for finding the first beat (chords and bass change there)
  const bandOf = new Int16Array(bins).fill(-1), bandSize = new Float32Array(BAND_COUNT);
  for (let b = 1; b < bins; b++) {
    const hz = (b * fs) / F;
    if (hz < 50 || hz >= 5000) continue;
    bandOf[b] = Math.min(BAND_COUNT - 1, Math.floor((Math.log(hz / 50) / Math.log(100)) * BAND_COUNT));
    bandSize[bandOf[b]]++;
  }
  const bands = new Float32Array(frames * BAND_COUNT);
  // also record each frame's pitch-class distribution (chroma, 12 semitones, 200 Hz – 4 kHz): the harmony cue for the first beat compares it from beat to beat
  const pitchClassOf = new Int8Array(bins).fill(-1);
  for (let b = 1; b < bins; b++) {
    const hz = (b * fs) / F;
    if (hz >= 200 && hz < 4000) pitchClassOf[b] = mod(Math.round(12 * Math.log2(hz / 440)) + 9, 12);
  }
  const chroma = new Float32Array(frames * 12);
  const compressPerBin = 1000 / F;           // log compression: log(1 + 1000·|X|/F)
  for (let f = 0; f < frames; f++) {
    const off = f * H;
    for (let i = 0; i < F; i++) buf[i] = x[off + i] * win[i];
    fft.packedForward(buf, spec);
    let flux = 0, lowFlux = 0;
    for (let b = 1; b < bins; b++) {
      const re = spec[2 * b], im = spec[2 * b + 1], v = Math.log1p(compressPerBin * Math.sqrt(re * re + im * im));
      const d = v - prev[b];
      if (d > 0) { flux += d * weight[b]; if (b < lowBins) lowFlux += d; }
      prev[b] = v;
      if (bandOf[b] >= 0) bands[f * BAND_COUNT + bandOf[b]] += v;
      if (pitchClassOf[b] >= 0) chroma[f * 12 + pitchClassOf[b]] += v;
    }
    for (let k = 0; k < BAND_COUNT; k++) if (bandSize[k]) bands[f * BAND_COUNT + k] /= bandSize[k];
    if (f > 0) { onset[f] = flux; lowOnset[f] = lowFlux; }
  }
  // Power at low frequencies (< 100 Hz, three first-order low-pass stages), averaged per frame (centred on the frame, one hop wide). Time-domain filtering rather than the 85 ms window above:
  // the half-beat check (halfBeatKick) needs the rise and fall of the kick within a beat, which a long window would smear out
  {
    const a = Math.exp((-2 * Math.PI * 100) / fs);
    let s1 = 0, s2 = 0, s3 = 0, frameIndex = -1, acc = 0;
    const start = F / 2 - H / 2;                    // frame f covers [f·H + start, f·H + start + H)
    for (let i = 0; i < n; i++) {
      s1 = a * s1 + (1 - a) * x[i]; s2 = a * s2 + (1 - a) * s1; s3 = a * s3 + (1 - a) * s2;
      const f = Math.floor((i - start) / H);
      if (f !== frameIndex) { if (frameIndex >= 0 && frameIndex < frames) lowPower[frameIndex] = acc / H; frameIndex = f; acc = 0; }
      acc += s3 * s3;
    }
    if (frameIndex >= 0 && frameIndex < frames) lowPower[frameIndex] = acc / H;
  }
  const half = Math.max(1, Math.round((0.2 * fs) / H));
  return { onset: aboveLocalMean(onset, half), low: aboveLocalMean(lowOnset, half), frameRate: fs / H,
           hop: H, frame: F, decimation: D, mono: x, monoRate: fs, bands, chroma, lowPower, length };
}

/** subtract the moving average (2·half+1 frames wide, about 0.4 s), keeping only what "stands out from its surroundings" */
function aboveLocalMean(x, half) {
  const n = x.length, out = new Float32Array(n);
  let acc = 0, count = 0;
  for (let i = 0; i < Math.min(n, half); i++) { acc += x[i]; count++; }
  for (let i = 0; i < n; i++) {
    if (i + half < n) { acc += x[i + half]; count++; }
    if (i - half - 1 >= 0) { acc -= x[i - half - 1]; count--; }
    out[i] = Math.max(0, x[i] - acc / count);
  }
  return out;
}

function autocorrelation(x, maxLag) {
  const n = x.length, r = new Float64Array(maxLag + 1);
  let mean = 0; for (let i = 0; i < n; i++) mean += x[i]; mean /= n;
  const y = new Float64Array(n); for (let i = 0; i < n; i++) y[i] = x[i] - mean;
  for (let lag = 0; lag <= maxLag; lag++) {
    let s = 0;
    for (let i = 0, m = n - lag; i < m; i++) s += y[i] * y[i + lag];
    r[lag] = s / (n - lag);
  }
  return r;
}

/** the complex component of x at period (frames): Σ x[k]·e^{−2πi·k/period}, k ∈ [from, to) */
function resonate(x, period, from, to) {
  const w = (2 * Math.PI) / period, c = Math.cos(w), s = Math.sin(w);
  let cr = Math.cos(w * from), ci = -Math.sin(w * from), re = 0, im = 0, total = 0;
  for (let k = from; k < to; k++) {
    const v = x[k];
    re += v * cr; im += v * ci; total += v;
    const nr = cr * c + ci * s; ci = ci * c - cr * s; cr = nr;       // multiply by e^{−iw}
    if ((k & 1023) === 1023) { const m = 1 / Math.hypot(cr, ci); cr *= m; ci *= m; }   // prevents accumulated error
  }
  return { re, im, total };
}

/**
 * Within ±REFINE_RANGE around guess, find the period P that maximises Σ_h |Σ_k x[k]·e^{−2πi·h·k/P}|² (h = 1, 2, 4).
 * With a constant tempo, only the right period makes the onsets of hundreds of beats add up in phase at these frequencies; rhythm patterns that differ between sections
 * (kicks on the beat in some, only off-beat hats in others) only lower the peak, they do not shift it. h = 2 and 4 sharpen the peak
 * and also cover cases where the beat frequency itself is cancelled by off-beats. Coarse search, then a fine search around the best point, then parabolic interpolation.
 */
function refinePeriod(x, guess) {
  const score = (P) => {
    let s = 0;
    for (const h of HARMONICS) { const z = resonate(x, P / h, 0, x.length); s += z.re * z.re + z.im * z.im; }
    return s;
  };
  let center = guess, step = guess * REFINE_RANGE / 40;
  for (let pass = 0; pass < 3; pass++) {
    let bestP = center, bestS = -Infinity, values = [];
    for (let i = -40; i <= 40; i++) { const P = center + i * step, v = score(P); values.push(v); if (v > bestS) { bestS = v; bestP = P; } }
    const k = Math.round((bestP - center) / step) + 40;
    if (k > 0 && k < 80) {
      const a = values[k - 1], b = values[k], c = values[k + 1], d = a - 2 * b + c;
      if (d < 0) bestP += (0.5 * (a - c) / d) * step;
    }
    center = bestP; step /= 16;
  }
  return center;
}

/**
 * Step 5: fold x (sample rate fs) by period (samples, fractional) and find where "the beat" is within a beat. Returns the position within a beat (samples),
 * or null when there is no clear onset. guess is only the starting point of the fold and does not affect the result.
 *   a. Find the beat: the folded energies of the low (< 150 Hz), mid (150 Hz – 2 kHz) and high (> 2 kHz) bands, each divided by its own mean;
 *      find the position over the whole beat where the sum of the three "rises" is largest. A kick has onsets in all three bands; off-beat hats only in the highs,
 *      off-beat bass only in the lows, so the largest sum is usually the beat.
 *   b. Locate: near a's result, use the energy above 300 Hz to find the steepest onset, then go back to where the energy reaches half.
 *      Not the lows: the low part of a kick sweeps down in pitch and takes 20–30 ms to peak, with a shape that varies by drum; the "click" of the onset is steep in the highs.
 */
function foldedOnset(x, fs, period, guess) {
  const binWidth = FOLD_BIN_SECONDS * fs, bins = Math.max(8, Math.floor(period / binWidth));
  const ms = (t) => Math.max(1, Math.round((t * 0.001 * fs) / binWidth));       // ms → slots
  /** band-pass (zero phase: filtered forwards and backwards) → energy → symmetric smoothing over smooth seconds → folded by the beat; returns the mean per slot */
  const fold = (lowHz, highHz, smooth) => {
    const y = Float32Array.from(x);
    const pass = () => { if (lowHz) filterInPlace(y, fs, lowHz, true); if (highHz) filterInPlace(y, fs, highHz, false); };
    pass(); y.reverse(); pass(); y.reverse();
    const n = y.length, h = Math.max(1, Math.round(fs * smooth)), sum = new Float64Array(bins), count = new Float64Array(bins);
    let acc = 0, phase = mod(-guess, period);          // position of sample i within the beat (incremented one by one, no modulo each time)
    for (let i = 0; i < Math.min(n, h); i++) acc += y[i] * y[i];
    for (let i = 0; i < n; i++) {
      if (i + h < n) acc += y[i + h] * y[i + h];
      if (i - h - 1 >= 0) acc -= y[i - h - 1] * y[i - h - 1];
      const j = Math.min(bins - 1, Math.floor(phase / binWidth));
      sum[j] += acc; count[j]++;
      if (++phase >= period) phase -= period;
    }
    const c = new Float64Array(bins);
    for (let j = 0; j < bins; j++) c[j] = count[j] ? sum[j] / count[j] : 0;
    return c;
  };
  const at = (c, j) => c[((j % bins) + bins) % bins];

  // a. Find the beat: the sum of the normalised rises of the three bands (rise = mean of the next 5 ms − mean of the previous 5 ms).
  //    bands with almost no energy (more than 30 dB below the strongest) get proportionally fewer votes, so stray noise there is not blown up into an "onset"
  const bands = [fold(0, 150, 0.003), fold(150, 2000, 0.001), fold(2000, 0, 0.001)];
  const means = bands.map((c) => c.reduce((a, b) => a + b, 0) / bins), loudest = Math.max(...means);
  const w = ms(5), rise = new Float64Array(bins);
  bands.forEach((c, b) => {
    const mean = means[b];
    if (!(mean > 0)) return;
    const vote = Math.min(1, mean / (BAND_VOTE_FLOOR * loudest));
    for (let j = 0; j < bins; j++) {
      let before = 0, after = 0;
      for (let k = 1; k <= w; k++) { before += at(c, j - k); after += at(c, j + k - 1); }
      rise[j] += vote * Math.max(0, (after - before) / w / mean);
    }
  });
  let beat = 0;
  for (let j = 1; j < bins; j++) if (rise[j] > rise[beat]) beat = j;
  if (!(rise[beat] > 0.3)) return null;                // no clear onset in the three bands combined

  // b. Locate: the steepest rise of energy above 300 Hz from 20 ms before to 10 ms after beat, then back to the half-height point
  const c = fold(FOLD_HIGHPASS_HZ, 0, 0.001), span = ms(1);
  let steep = beat, best = -Infinity;
  for (let j = beat - ms(20); j <= beat + ms(10); j++) { const slope = at(c, j + span) - at(c, j - span); if (slope > best) { best = slope; steep = j; } }
  const reach = ms(40);
  let floor = Infinity, peak = -Infinity;
  for (let j = steep - reach; j <= steep; j++) floor = Math.min(floor, at(c, j));
  for (let j = steep; j <= steep + reach; j++) peak = Math.max(peak, at(c, j));
  if (!(peak > floor)) return guess + (beat + 0.5) * binWidth;
  const level = floor + ONSET_FRACTION * (peak - floor);
  // find slot j where c goes from below level to not below level (c[j−1] < level ≤ c[j]), with linear interpolation between the two slots
  let j = steep;
  if (at(c, j) < level) { while (j < steep + reach && at(c, j) < level) j++; }
  else { while (j > steep - reach && at(c, j - 1) >= level) j--; }
  const a = at(c, j - 1), b = at(c, j), u = b > a ? (level - a) / (b - a) : 0;
  return guess + (j - 1 + Math.max(0, Math.min(1, u)) + 0.5) * binWidth;
}

/** second-order low-pass / high-pass (Q = 0.707), in place; coefficients from R. Bristow-Johnson's "Audio EQ Cookbook" (RBJ) */
function filterInPlace(x, fs, hz, highpass) {
  const w = (2 * Math.PI * hz) / fs, alpha = Math.sin(w) / (2 * Math.SQRT1_2), cw = Math.cos(w), a0 = 1 + alpha;
  const b0 = (highpass ? (1 + cw) / 2 : (1 - cw) / 2) / a0, b1 = (highpass ? -(1 + cw) : 1 - cw) / a0, b2 = b0;
  const a1 = (-2 * cw) / a0, a2 = (1 - alpha) / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = x[i], out = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = v; y2 = y1; y1 = out; x[i] = out;
  }
}
