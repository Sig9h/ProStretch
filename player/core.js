// core.js — the player's browser-independent parts, testable directly in Node (test/player/player.test.mjs):
//   settings (defaults, ranges, sanitising), BPM sync multiplier, final engine parameters, play order and modes, knob scales, time formatting;
//   cache keys and the pinned beat grid of songs the user adjusted; waveform peaks; beat grids (straight and per-beat) for the metronome and loops;
//   EQ / balance formulas; the song list's search, sort and folder views; cover colours for the background; small decoding and memory helpers.
import { limitAligned, OUT_LIMIT } from "../engine/lookahead-limiter.js?v=1";

export const TEMPO_MIN = 0.05, TEMPO_MAX = 4;           // tempo range the engine accepts (×0.05 = 20× longer; the engine stretches at most 128×, see engine/pro-vocoder.js)
export const SPEED_MIN = 0.05, SPEED_MAX = 4;           // widest range of the tempo knob (the engine's whole range)
export const SPEED_MIN_DEFAULT = 0.15;                  // normal lowest tempo; SPEED_MIN only after turning on "Extra-Slow Speeds" (Settings → Speed & Pitch)
/** the lowest tempo currently allowed (depends on the "Extra-Slow Speeds" setting) */
export const speedFloor = (s) => (s && s.extraSlow ? SPEED_MIN : SPEED_MIN_DEFAULT);
/** small phones (iPhone SE class: the screen's long side at most 760, short side under 640): the playback area is short there, and the scrolling waveform reads better in it than the flowing wave */
export const smallPhone = (w, h) => Math.max(w, h) <= 760 && Math.min(w, h) < 640;
/** the waveform style in use: the one chosen in settings, or, while none has been chosen, the scrolling one on small phones and the flowing one elsewhere */
export const waveStyleOf = (s, screenW, screenH) => (s.waveStyle === "flow" || s.waveStyle === "scroll" ? s.waveStyle : smallPhone(screenW, screenH) ? "scroll" : "flow");
/**
 * Whether one side of the screen has a "strip reserved by the system" (the foldable iPhone Duo puts time and signal vertically in a strip on the right); if so, the knob row goes vertically into it.
 * insets = the safe area reported by native code { top, bottom, left, right }. Returns "r" / "l" / "".
 * Rule: the safe area on one side is wide (≥ 60) and **the other side has almost none** (< 20).
 * An ordinary iPhone in landscape has about 60 on both sides (the Dynamic Island on one side, symmetric padding on the other); that is not a system side strip.
 */
export function sideStripOf(insets) {
  const l = +(insets && insets.left) || 0, r = +(insets && insets.right) || 0;
  if (r >= 60 && l < 20) return "r";
  if (l >= 60 && r < 20) return "l";
  return "";
}
export const PITCH_RANGE = 24;                          // pitch knob ±24 semitones
export const FORMANT_RANGE = 24;                        // formant shift ±24 semitones
export const BPM_MIN = 60, BPM_MAX = 200;               // range of the sync target BPM
export const SONG_BPM_MIN = 30, SONG_BPM_MAX = 300;     // range a song's own BPM can be set to by hand (typed, tapped along, stepped), and what a tag's BPM is believed within
// folding: if the direct multiplier is within this range it is used as is; only outside it (say 64 → 128 needing ×2) is half / double time alignment considered
export const FOLD_LOW = 2 / 3, FOLD_HIGH = 3 / 2;
export const LOUDNESS_TARGET = -13;                     // loudness levelling: only pulls down to this loudness (LUFS), never boosts
// play modes: in order then stop / loop the list / repeat one / shuffle (shuffle also plays a full round before starting another)
export const PLAY_MODES = ["order", "loop", "one", "shuffle"];
export const PLAY_MODE_NAMES = { order: "In Order", loop: "Repeat All", one: "Repeat One", shuffle: "Shuffle" };
// 5-band graphic EQ: the lowest band is a low shelf, the highest a high shelf, the three in between are peaking; each ±12 dB
export const EQ_FREQS = [60, 230, 910, 3600, 14000];
export const EQ_RANGE = 12;
export const EQ_Q = 0.9;
// detailed mode: 10 bands, one per octave (31 Hz – 16 kHz, the whole audible range). Shelves at both ends, peaking in between; each band covers one octave, so Q is higher than in the 5-band EQ
export const EQ_FULL_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const EQ_FULL_Q = 1.41;
/** the EQ currently in use: { full, freqs, gains, q } (eqMode = "full" in settings is 10 bands, anything else 5) */
export const eqSpec = (s) => (s.eqMode === "full" ? { full: true, freqs: EQ_FULL_FREQS, gains: s.eqFull, q: EQ_FULL_Q } : { full: false, freqs: EQ_FREQS, gains: s.eq, q: EQ_Q });
/** convert 5-band gains (presets) to 10 bands: interpolate on log frequency between neighbouring bands, rounded to 0.5 dB; below the lowest / above the highest band use the end values */
export function expandEq(gains, from = EQ_FREQS, to = EQ_FULL_FREQS) {
  return to.map((f) => {
    if (f <= from[0]) return gains[0];
    if (f >= from[from.length - 1]) return gains[from.length - 1];
    let i = 0; while (from[i + 1] < f) i++;
    const t = Math.log(f / from[i]) / Math.log(from[i + 1] / from[i]);
    return Math.round((gains[i] + (gains[i + 1] - gains[i]) * t) * 2) / 2;
  });
}
export const EQ_PRESETS = [
  { id: "flat", name: "Flat", gains: [0, 0, 0, 0, 0] },
  { id: "bass", name: "Bass", gains: [6, 3, 0, 0, 0] },
  { id: "vocal", name: "Vocal", gains: [-2, 0, 3, 3, 0] },
  { id: "treble", name: "Treble", gains: [0, 0, 0, 3, 6] },
  { id: "loud", name: "Loudness", gains: [5, 2, -1, 1, 4] },
];
export const SORT_KEYS = [["default", "Folder Order"], ["title", "Title"], ["artist", "Artist"], ["bpm", "BPM"], ["duration", "Duration"], ["mtime", "Date Modified"]];

export const DEFAULT_SETTINGS = {
  sync: false,          // sync every song to the same BPM
  targetBpm: 128,
  fold: true,           // when too far apart, align at half / double time (64 → 128 is not stretched by ×2)
  speed: 1,             // tempo knob (multiplied on top of the sync multiplier)
  pitch: 0,             // pitch knob (semitones)
  pitchStep: 0.5,       // semitones per step of the pitch knob (0.1 / 0.5 / 1, or a custom value)
  pitchRange: 12,       // range of the pitch knob: ±12 or ±24 semitones
  tagBpm: true,         // if the song file has a BPM tag, prefer it over the measured one
  compOn: false,        // compressor on / off
  comp: "medium",       // which compressor setting: light / medium / heavy (the three simple presets) / custom (detailed mode, using the five numbers below)
  compThreshold: -16, compRatio: 3, compAttack: 8, compRelease: 140, compMakeup: 3,
  octaveFix: true,      // double-tempo fix: for songs measured too slow (drum & bass detected at half speed), double automatically when the small learned model is confident
  halfBeat: true,       // half-beat fix: during analysis, check whether the beat grid is half a beat off (syncopated songs)
  formantMode: "basic", // where the formant applies: basic = the whole song; advanced = vocals only (only available when the song has been separated and has a vocal stem)
  stemModel: "",        // which model to use for stem separation (the id chosen in the Models page; empty = the first installed)
  modelSources: [],     // model sources added by the user (JSON URLs)
  lang: "auto",         // interface language: auto = follow the system
  theme: "auto",        // appearance: auto = follow the system, light / dark = fixed (theme-boot.js applies it before the page is drawn)
  debug: false,         // debug info at the top of the screen (audio buffer, underruns…)
  haptics: true,        // haptic feedback (a light buzz when tapping and dragging)
  vinyl: false,         // tempo also changes pitch (vinyl / nightcore effect): pitch follows tempo
  formantOn: false,     // formant processing: on = timbre (formants) does not follow pitch shifts, so voices do not turn into chipmunks
  formant: 0,           // formant shift (semitones), applied on top of "keep as is"
  normalize: true,      // loudness levelling
  mode: "loop",         // play mode: order / loop / one / shuffle
  eqOn: false,          // EQ on / off
  eq: [0, 0, 0, 0, 0],  // 5-band gains (dB)
  extraSlow: false,     // very slow speeds: tempo down to ×0.05 (×0.15 when off)
  eqMode: "simple",     // EQ mode: simple = 5 bands, full = 10 bands (detailed); each mode keeps its own gains, switching loses nothing
  eqFull: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  balance: 0,           // balance: -1 left channel only, 0 unchanged, 1 right channel only
  metro: false,         // metronome
  metroVol: 0.6,        // metronome volume (0..1)
  waveStyle: "auto",    // waveform style: flow = the flowing colour wave, scroll = a waveform of the sound being played, scrolling right to left; auto (not chosen yet) = see waveStyleOf
  sortBy: "default",    // list sort order
  sortDesc: false,
  folders: true,        // when the chosen folder has subfolders: show the list folder by folder (off = all songs in one flat list)
};

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/**
 * The multiplier needed to sync a song to targetBpm.
 * With fold = true, if the direct multiplier is outside [2/3, 3/2], pick whichever of bpm×½, bpm, bpm×2 gives a multiplier closest to 1:
 * 90 → 128 is still ×1.42 and 150 → 128 is ×0.85; but 64 → 128 (really half-time notation) is ×1 rather than ×2, and 75 → 128 is treated as 150, giving ×0.85.
 * @returns {{ ratio, bpm (the BPM used, after folding), fold (½ / 1 / 2) }} or null (no BPM)
 */
export function lockRatio(songBpm, targetBpm, { fold = true } = {}) {
  if (!(songBpm > 0) || !(targetBpm > 0)) return null;
  const direct = targetBpm / songBpm;
  let best = { ratio: direct, bpm: songBpm, fold: 1 };
  if (fold && (direct < FOLD_LOW || direct > FOLD_HIGH)) {
    for (const f of [0.5, 2]) {
      const r = targetBpm / (songBpm * f);
      if (Math.abs(Math.log(r)) < Math.abs(Math.log(best.ratio))) best = { ratio: r, bpm: songBpm * f, fold: f };
    }
  }
  return best;
}

// How "energetic" a song is (0 = piano pieces, ambient; 1 = drum-heavy electronic music).
// It measures the song's average "onset strength" (how much the spectrum changes frame to frame, which beat detection computes anyway; independent of volume and how hard the master is compressed).
// Measured on a library: calm pieces 1.1–1.6, marches 1.8, electronic and pop 3.0–5.5, with a wide empty gap in between, so this one number is enough.
// It does not try to recognise "genre": what matters is not what it is called but how busy it is.
export const ENERGY_FLUX = [1.6, 4.0];
export function energyFromFlux(flux) {
  if (!Number.isFinite(flux)) return null;
  return Math.round(clamp((flux - ENERGY_FLUX[0]) / (ENERGY_FLUX[1] - ENERGY_FLUX[0]), 0, 1) * 100) / 100;
}
/**
 * Energy value → multiplier for the flowing wave's motion (0.4 … 1.25; unknown = 1).
 * Two segments: 0 → 0.45 rises from 0.4 to 1 (quiet songs are clearly calmer, normal songs basically unchanged), 0.45 → 1 rises from 1 to 1.25 (the busier, the freer).
 */
export function waveDrive(energy, on = true) {
  if (!on || !Number.isFinite(energy)) return 1;
  const e = clamp(energy, 0, 1);
  return Math.round((e < 0.45 ? 0.4 + (0.6 / 0.45) * e : 1 + 0.25 * ((e - 0.45) / 0.55)) * 1000) / 1000;
}
/**
 * Keep only the audio of a FLAC file: drop cover art, tags and other metadata blocks, leaving the header, STREAMINFO (needed for decoding) and the audio data after it.
 * Some FLAC files have malformed picture blocks (a tagging tool's fault): system players do not care, but browser decoders reject the whole file ("Unable to decode").
 * The audio data itself is fine and decodes once those blocks are removed. Returns null if it is not FLAC or the header cannot be parsed.
 * @param {ArrayBuffer} buffer the whole file
 */
export function flacAudioOnly(buffer) {
  const b = new Uint8Array(buffer);
  if (b.length < 42 || b[0] !== 0x66 || b[1] !== 0x4c || b[2] !== 0x61 || b[3] !== 0x43) return null;      // "fLaC"
  let p = 4, info = null;
  for (let guard = 0; guard < 128; guard++) {
    if (p + 4 > b.length) return null;
    const last = b[p] & 0x80, type = b[p] & 0x7f, len = (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3];
    if (p + 4 + len > b.length) return null;
    if (type === 0 && !info) info = b.subarray(p, p + 4 + len);
    p += 4 + len;
    if (last) break;
  }
  if (!info || p >= b.length) return null;
  const out = new Uint8Array(4 + info.length + (b.length - p));
  out.set(b.subarray(0, 4), 0);
  out.set(info, 4);
  out[4] = 0x80;                                           // STREAMINFO: type 0, marked as "the last metadata block"
  out.set(b.subarray(p), 4 + info.length);
  return out.buffer;
}
/** decodeAudioData of this audio context as a promise, in whichever form the browser has it (callbacks only, or returning a promise) → AudioBuffer */
export const decodeData = (ctx, bytes) => new Promise((resolve, reject) => { const p = ctx.decodeAudioData(bytes, resolve, reject); if (p && p.then) p.then(resolve, reject); });
/**
 * Decode a whole file with this audio context → AudioBuffer (at the context's sample rate).
 * A FLAC that will not decode usually has malformed cover / tag blocks: they are removed, only the audio is kept, and it is tried once more (see flacAudioOnly)
 */
export async function decodeWhole(ctx, file) {
  try { return await decodeData(ctx, await file.arrayBuffer()); }
  catch (err) {
    const bare = flacAudioOnly(await file.arrayBuffer());
    if (!bare) throw err;
    return await decodeData(ctx, bare);
  }
}
// More than two channels (surround) → stereo. Layouts are told from the channel count, in the order decoders hand the channels out
// (the WAVE order: L R C LFE, then the surround pairs): 3 = L R C, 4 = quad (L R Ls Rs), 5 = L R C Ls Rs, 6 = 5.1, 8 = 7.1.
// The fold-down is the one of ITU-R BS.775: L′ = L + 0.7071·C + 0.7071·Ls (R′ likewise), the LFE left out.
// Each side is then divided by the sum of its coefficients (2.414 for 5.1), so it is a weighted average of the channels that go into it and can never
// peak above the loudest of them: a file that does not clip does not clip folded down either. The scale is fixed per layout, not measured on the song,
// so a song read in pages folds down exactly as it does decoded whole. Other channel counts have no agreed layout: the first two channels are used.
const SURROUND = { 3: { c: 2, s: [] }, 4: { c: -1, s: [2] }, 5: { c: 2, s: [3] }, 6: { c: 2, s: [4] }, 8: { c: 2, s: [4, 6] } };      // c = the centre, s = each left surround (its right one is the next channel)
/**
 * How n channels fold down to stereo: { left, right }, each a list of [channel, gain] whose gains add up to 1. null = no fold-down for this count (use the first two channels)
 * @returns {{ left: [number, number][], right: [number, number][] } | null}
 */
export function downmixGains(n) {
  const lay = SURROUND[n];
  if (!lay) return null;
  const k = Math.SQRT1_2, sum = 1 + (lay.c >= 0 ? k : 0) + lay.s.length * k;
  const side = (front, off) => [[front, 1 / sum], ...(lay.c >= 0 ? [[lay.c, k / sum]] : []), ...lay.s.map((ch) => [ch + off, k / sum])];
  return { left: side(0, 0), right: side(1, 1) };
}
/**
 * Decoded channels (one Float32Array each) → at most two. One or two channels come back as they are; surround is folded down (see downmixGains),
 * written over the first two arrays: no second copy of the song is made, and the arrays of the other channels are left for the caller to free
 */
export function downmixStereo(channels) {
  const mix = downmixGains(channels.length);
  if (!mix) return channels.slice(0, 2);
  const L = channels[0], R = channels[1], n = L.length;
  // the fronts only go into their own side, so each side can be written in place
  for (const [out, terms] of [[L, mix.left], [R, mix.right]]) {
    const g0 = terms[0][1];
    for (let i = 0; i < n; i++) out[i] *= g0;
    for (let t = 1; t < terms.length; t++) { const x = channels[terms[t][0]], g = terms[t][1]; for (let i = 0; i < n; i++) out[i] += g * x[i]; }
  }
  return [L, R];
}
/**
 * The channels of a decoded AudioBuffer as at most two arrays (see downmixStereo). No copy: these are the decoder's own blocks.
 * free: the blocks of the other channels are freed at once (a 5.1 song decodes to three times the memory of a stereo one)
 */
export function stereoOf(buf, free = true) {
  const all = [];
  for (let c = 0; c < buf.numberOfChannels; c++) all.push(buf.getChannelData(c));
  const out = downmixStereo(all);
  if (free && all.length > 2) releaseBuffers(all.slice(2));
  return out;
}
// Compressor. The three simple presets are tuned and never startle whichever is chosen; in detailed mode every number is clamped to the ranges below (makeup gain at most +12 dB).
// However it is set, the look-ahead limiters after it keep peaks below full scale, but loudness can be pushed very high, so detailed mode shows a warning.
export const COMP_MODES = ["light", "medium", "heavy", "custom"];
export const COMP_PRESETS = {
  light: { compThreshold: -10, compRatio: 2, compAttack: 10, compRelease: 160, compMakeup: 1 },
  medium: { compThreshold: -16, compRatio: 3, compAttack: 8, compRelease: 140, compMakeup: 3 },
  heavy: { compThreshold: -22, compRatio: 5, compAttack: 5, compRelease: 120, compMakeup: 5 },
};
export const COMP_LIMITS = { compThreshold: [-40, 0], compRatio: [1, 10], compAttack: [1, 100], compRelease: [30, 600], compMakeup: [0, 12] };
/** settings → compressor parameters for the playback thread / export thread */
export function compConfig(s) {
  const v = COMP_PRESETS[s.comp] || s;
  return { on: !!s.compOn, thresholdDb: v.compThreshold, ratio: v.compRatio, kneeDb: 6, attackMs: v.compAttack, releaseMs: v.compRelease, makeupDb: v.compMakeup };
}
/**
 * Parameters sent to the engine. track = { bpm } (optional), s = settings.
 * tempo = sync multiplier × tempo knob (limited to the engine's range); in vinyl mode pitch also gets 12·log2(tempo).
 * Formant: formantOn off = the engine does no formant processing (timbre follows pitch); on = formants stay in place, then shift by formant.
 * @returns {{ tempo, pitchSemitones, formantEnabled, formantPreserve, formantSt, lock }}
 */
export function engineParams(track, s) {
  const lock = s.sync && track ? lockRatio(track.bpm, s.targetBpm, { fold: s.fold }) : null;
  const tempo = clamp((lock ? lock.ratio : 1) * s.speed, TEMPO_MIN, TEMPO_MAX);
  const pitch = s.pitch + (s.vinyl ? 12 * Math.log2(tempo) : 0);
  return { tempo, pitchSemitones: clamp(pitch, -24, 24), formantEnabled: !!s.formantOn, formantPreserve: false, formantSt: s.formantOn ? s.formant : 0, lock };
}

/** the BPM being heard right now (null for songs without a BPM) */
export function effectiveBpm(track, s) {
  if (!track || !(track.bpm > 0)) return null;
  const p = engineParams(track, s);
  return (p.lock ? p.lock.bpm : track.bpm) * p.tempo;
}

/** loudness levelling gain (linear): only reduces, never boosts; 1 when loudness was not measured */
export function normalizeGain(lufs, target = LOUDNESS_TARGET) {
  if (!Number.isFinite(lufs)) return 1;
  return Math.pow(10, Math.max(-12, Math.min(0, target - lufs)) / 20);
}

/**
 * Play order: a permutation of 0..n-1. shuffle = shuffled (first goes first), otherwise list order.
 * rand can be injected (for tests)
 */
export function playOrder(n, { shuffle = false, first = null, rand = Math.random } = {}) {
  const order = Array.from({ length: n }, (_, i) => i);
  if (!shuffle) return order;
  for (let i = n - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  if (first != null) { const k = order.indexOf(first); if (k > 0) { order.splice(k, 1); order.unshift(first); } }
  return order;
}

/** convert a play mode into two flags: whether to shuffle, and whether to wrap around at the end */
export const modeFlags = (mode) => ({ shuffle: mode === "shuffle", repeat: mode !== "order", one: mode === "one" });

/** the next / previous song after current in order (step = ±1); at the end, wrap if repeat, otherwise null */
export function stepIndex(order, current, step = 1, repeat = true) {
  if (!order.length) return null;
  const k = order.indexOf(current);
  if (k < 0) return order[0];
  const j = k + step;
  if (j >= 0 && j < order.length) return order[j];
  return repeat ? order[(j + order.length) % order.length] : null;
}

/**
 * Tempo knob position (-1..1) ↔ multiplier: the centre is ×1, fully right ×4, fully left the lowest tempo currently allowed
 * (min: normally ×0.15, ×0.05 with "Extra-Slow Speeds"; omitted = ×0.05). Each half turn is computed separately, so ×1 always stays at the centre.
 *
 * The scale is not linear: first compute "how far from ×1" on a log scale (0..1), then raise it to SPEED_CURVE,
 * which spreads out the range near ×1 and squeezes the extremes to the edges. With a pure log scale ×0.79 covers only 12% of the left half turn, an arc you can barely see on the knob;
 * this curve gives 29% (×0.9 → 18%, ×0.5 → 55%, ×0.25 → 83%; on the right ×1.25 → 34%, ×2 → 66%).
 * the commonly used tempos are all near ×1, and this range is also finer to turn.
 */
const SPEED_HIGH_OCT = Math.log2(SPEED_MAX), SPEED_CURVE = 0.6;
export const speedToKnob = (v, min = SPEED_MIN) => { const l = clamp(v >= 1 ? Math.log2(v) / SPEED_HIGH_OCT : Math.log2(v) / -Math.log2(min), -1, 1); return Math.sign(l) * Math.pow(Math.abs(l), SPEED_CURVE); };
export const knobToSpeed = (p, min = SPEED_MIN) => { const l = Math.sign(p) * Math.pow(Math.min(1, Math.abs(p)), 1 / SPEED_CURVE); return clamp(Math.pow(2, l >= 0 ? l * SPEED_HIGH_OCT : l * -Math.log2(min)), min, SPEED_MAX); };

/** seconds → "m:ss" */
export function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** a file's cache key: path + size + modification time (a changed file is analysed again) */
export const cacheKey = (file) => `${file.webkitRelativePath || file.name}|${file.size}|${file.lastModified || 0}`;

// ---------------------------------------------------------------- songs the user adjusted: pin the beat grid from when they adjusted it
// The metronome's "offset for this song" (ms), "which beat is the first of the bar" and "off-beat" are all relative to the analysed grid (where beat 0 is, anchor, and which per-beat table).
// Analysis can be redone: a new version with a changed beat detector bumps the cache version and re-measures everything; switching the half-beat / double-tempo fix or clearing the cache also re-measures. If the re-measured grid moves even slightly,
// the offset and first beat the user aligned go off with it. So for songs where these were adjusted, a separate copy of the grid at that time is kept ("pinned") and used however often it is re-measured;
// only "Reset" in the metronome, which clears the user's adjustments, unpins it so it follows detection again.
// A manually edited BPM and the time signature are absolute values, independent of the grid, and need no pin (they are stored per file anyway and re-analysis never overwrites them).
// All of these are keyed by cacheKey: changing how cacheKey is built would orphan everyone's adjusted songs; changing it means migrating all of these stores along with it.
/** the pinned fields (same as the fields of the same name on each library track) */
export const PIN_FIELDS = ["detectedBpm", "anchor", "beatsPerBar", "barOffset", "beats", "halfShift"];
/** whether this song's own beat settings ({ ms, bar, per, half }) include anything relative to the grid: offset, first beat, off-beat ("shift half a beat on the detected grid") */
export const needsPin = (beat) => !!beat && (Math.round(Number(beat.ms) || 0) !== 0 || beat.bar != null || beat.half != null);
/** take a snapshot of this song's current analysis (fields not analysed yet are empty: the user heard the grid without them at that time) */
export function gridPin(t) {
  return {
    detectedBpm: t.detectedBpm > 0 ? t.detectedBpm : null,
    anchor: Number.isFinite(t.anchor) ? t.anchor : null,
    beatsPerBar: Number.isInteger(t.beatsPerBar) && t.beatsPerBar >= 1 ? t.beatsPerBar : 4,
    barOffset: Number.isInteger(t.barOffset) ? t.barOffset : null,
    beats: t.beats && t.beats.length ? Array.from(t.beats) : null,
    halfShift: !!t.halfShift,
  };
}
/** read back a stored one: fields of the wrong type count as empty; if it is not even an object, drop it */
export function sanitizePin(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  const beats = Array.isArray(p.beats) && p.beats.length >= 2 && p.beats.every((x, k) => Number.isFinite(x) && (k === 0 || x > p.beats[k - 1])) ? p.beats : null;
  return gridPin({ ...p, beats });
}

/** merge saved settings: unknown keys dropped, wrong types replaced by defaults, numbers clamped to their ranges */
export function sanitizeSettings(saved) {
  const s = { ...DEFAULT_SETTINGS, eq: [...DEFAULT_SETTINGS.eq], eqFull: [...DEFAULT_SETTINGS.eqFull] };
  if (saved && typeof saved === "object") {
    for (const k of Object.keys(s)) if (k !== "eq" && k !== "eqFull" && typeof saved[k] === typeof s[k] && (typeof s[k] !== "number" || Number.isFinite(saved[k]))) s[k] = saved[k];
    if (Array.isArray(saved.eq)) s.eq = s.eq.map((d, i) => (Number.isFinite(saved.eq[i]) ? clamp(Math.round(saved.eq[i] * 2) / 2, -EQ_RANGE, EQ_RANGE) : d));
    if (Array.isArray(saved.eqFull)) s.eqFull = s.eqFull.map((d, i) => (Number.isFinite(saved.eqFull[i]) ? clamp(Math.round(saved.eqFull[i] * 2) / 2, -EQ_RANGE, EQ_RANGE) : d));
  }
  s.modelSources = Array.isArray(s.modelSources) ? [...new Set(s.modelSources.filter((u) => typeof u === "string" && u.length < 500))].slice(0, 12) : [];
  if (!PLAY_MODES.includes(s.mode)) s.mode = DEFAULT_SETTINGS.mode;
  if (s.waveStyle !== "flow" && s.waveStyle !== "scroll") s.waveStyle = "auto";
  if (s.eqMode !== "full") s.eqMode = "simple";
  if (s.theme !== "light" && s.theme !== "dark") s.theme = "auto";
  if (!SORT_KEYS.some(([k]) => k === s.sortBy)) s.sortBy = "default";
  s.balance = clamp(s.balance, -1, 1);
  s.metroVol = clamp(s.metroVol, 0, 1);
  s.targetBpm = clamp(Math.round(s.targetBpm * 10) / 10, BPM_MIN, BPM_MAX);
  s.speed = clamp(s.speed, speedFloor(s), SPEED_MAX);
  s.pitchRange = s.pitchRange === 24 ? 24 : 12;
  s.pitchStep = clamp(Math.round(s.pitchStep * 100) / 100, 0.01, 12);
  s.pitch = clamp(s.pitch, -s.pitchRange, s.pitchRange);
  if (!COMP_MODES.includes(s.comp)) s.comp = "medium";
  for (const [k, [lo, hi]] of Object.entries(COMP_LIMITS)) s[k] = clamp(s[k], lo, hi);
  s.formant = clamp(s.formant, -FORMANT_RANGE, FORMANT_RANGE);
  return s;
}

/**
 * Waveform (for the progress bar): split the whole song into bins segments, compute each segment's loudness (RMS of left/right averaged, sampled), normalise to 0..1 and compress slightly (^0.8).
 * RMS rather than peak: modern songs are mastered so loud that peaks are nearly the same everywhere and the waveform would be a flat line; RMS shows the rise and fall of verse, chorus and drop.
 * A silent song returns all zeros.
 * @returns {Float32Array} of length bins
 */
export function computePeaks(channels, bins = 1024) {
  const out = new Float32Array(bins);
  if (!channels || !channels.length || !channels[0].length) return out;
  const n = channels[0].length, L = channels[0], R = channels[1] || channels[0];
  const per = n / bins, stride = Math.max(1, Math.floor(per / 512));      // looking at at most 512 points per segment is enough
  let max = 0;
  for (let b = 0; b < bins; b++) {
    const s = Math.floor(b * per), e = Math.min(n, Math.floor((b + 1) * per));
    let sum = 0, cnt = 0;
    for (let i = s; i < e; i += stride) { const v = (L[i] + R[i]) * 0.5; sum += v * v; cnt++; }
    out[b] = cnt ? Math.sqrt(sum / cnt) : 0;
    if (out[b] > max) max = out[b];
  }
  if (max > 0) for (let b = 0; b < bins; b++) out[b] = Math.pow(out[b] / max, 0.8);
  return out;
}

/**
 * A waveform arriving piece by piece (long songs read page by page, or only the start decoded so far): draw as far as it has been read, without waiting for the whole song.
 * Each segment's loudness is computed as in computePeaks (RMS → divide by the maximum → ^0.8); the maximum is "so far", so when something louder arrives later the earlier bars shrink a little,
 * and once everything is read the result is the same as computing the whole song at once.
 *   const ps = new PeakStream(total seconds);  ps.add(start second, L, R, sample rate);  ps.ready (fraction of the song read);  ps.peaks()
 */
export class PeakStream {
  constructor(duration, bins = 1024) {
    this.duration = Math.max(1e-6, duration || 0); this.bins = bins;
    this.raw = new Float32Array(bins); this.max = 0; this.ready = 0;
  }
  /** a segment starting at second t. Must be given in order, one after another (a bin spanning two segments is computed from its first half until the next segment completes it) */
  add(t, L, R, sr, stride = 16) {
    R = R || L;
    const per = this.duration / this.bins, end = t + L.length / sr;
    for (let b = Math.max(0, Math.floor(t / per)); b < this.bins && b * per < end; b++) {
      const s = Math.max(0, Math.round((b * per - t) * sr)), e = Math.min(L.length, Math.round(((b + 1) * per - t) * sr));
      let sum = 0, n = 0;
      for (let i = s; i < e; i += stride) { const v = (L[i] + R[i]) * 0.5; sum += v * v; n++; }
      if (!n) continue;
      const v = Math.sqrt(sum / n);
      if (v > this.raw[b]) this.raw[b] = v;
      if (v > this.max) this.max = v;
    }
    this.ready = Math.max(this.ready, Math.min(1, end / this.duration));
    return this;
  }
  /** bins already computed (RMS, computed on the native side), starting at bin b0. Also given in order */
  addRms(b0, values) {
    for (let i = 0; i < values.length && b0 + i < this.bins; i++) {
      const v = +values[i] || 0;
      if (v > this.raw[b0 + i]) this.raw[b0 + i] = v;
      if (v > this.max) this.max = v;
    }
    this.ready = Math.max(this.ready, Math.min(1, (b0 + values.length) / this.bins));
    return this;
  }
  /**
   * the coarse version: every k bins merged into one (RMS of the k loudnesses), normalised the same way. The detail view's fine waveform and the progress bar's coarse one both come from one read of the file
   * (bins must be a multiple of k)
   */
  coarse(k) {
    const n = Math.floor(this.bins / k), raw = new Float32Array(n);
    let max = 0;
    for (let b = 0; b < n; b++) {
      let sum = 0;
      for (let i = 0; i < k; i++) { const v = this.raw[b * k + i]; sum += v * v; }
      raw[b] = Math.sqrt(sum / k);
      if (raw[b] > max) max = raw[b];
    }
    if (max > 0) for (let b = 0; b < n; b++) raw[b] = Math.pow(raw[b] / max, 0.8);
    return raw;
  }
  /** the current waveform (0..1). A new copy each time */
  peaks() {
    const out = new Float32Array(this.bins);
    if (this.max > 0) for (let b = 0; b < this.bins; b++) out[b] = Math.pow(this.raw[b] / this.max, 0.8);
    return out;
  }
}

/**
 * how many bins the detail view's fine waveform has: about 50 per second, a multiple of 1024 (the progress bar's 1024 bins are merged from it, see PeakStream.coarse), at most 512×
 * (songs up to nearly 3 hours get 50 bins per second, about 2 MB; only longer songs get wider bins). Returns { bins, k }
 */
export function detailBins(duration, base = 1024) {
  const k = clamp(Math.ceil(((duration || 0) * 50) / base), 1, 512);
  return { bins: base * k, k };
}

/**
 * the time (seconds) of the beat nearest pos (null without a BPM). floor = true: the last beat not after pos
 */
export function nearestBeat(grid, pos, offset = 0, floor = false) {
  if (!grid || !(grid.bpm > 0) || !Number.isFinite(pos)) return null;
  const x = beatIndex(grid, pos - offset), k = floor ? Math.floor(x + 1e-6) : Math.round(x), t = beatTime(grid, k) + offset;
  return Number.isFinite(t) ? Math.max(0, t) : null;
}
/** the time n beats after the beat at time (n may be fractional or negative) */
export function beatAfter(grid, time, n, offset = 0) {
  if (!grid || !(grid.bpm > 0) || !Number.isFinite(time)) return null;
  const t = beatTime(grid, Math.round(beatIndex(grid, time - offset)) + n) + offset;
  return Number.isFinite(t) ? t : null;
}
/** how many beats from a to b (on this song's grid) */
export function beatsSpan(grid, a, b, offset = 0) {
  if (!grid || !(grid.bpm > 0)) return null;
  const n = beatIndex(grid, b - offset) - beatIndex(grid, a - offset);
  return Number.isFinite(n) ? n : null;
}

export const LOOP_MIN = 0.02;                           // seconds: the shortest A–B loop (the playback thread's own limit, LOOP_MIN in audio/stretch-worklet.js)
/**
 * saved loop points (one list per song): keep only sensible ones (0 ≤ a < b, at least LOOP_MIN), rounded to ms, at most 32
 * @returns {{ a, b }[]}
 */
export function sanitizeLoops(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const x of list) {
    const a = Math.round(Number(x && x.a) * 1000) / 1000, b = Math.round(Number(x && x.b) * 1000) / 1000;
    if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b - a < LOOP_MIN) continue;
    if (out.some((o) => Math.abs(o.a - a) < 0.002 && Math.abs(o.b - b) < 0.002)) continue;
    out.push({ a, b });
    if (out.length >= 32) break;
  }
  return out;
}
/** time with decimals: 1:23.45 (for the detail view and loop points) */
export function fmtTimeFine(sec, digits = 2) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const p = Math.pow(10, digits), total = Math.round(sec * p) / p, m = Math.floor(total / 60), s = total - m * 60;
  return `${m}:${s.toFixed(digits).padStart(digits + 3, "0")}`;
}

/**
 * The two decoded channels are no longer needed (packed to 16 bits for the playback thread, waveform and BPM computed): free the memory right away instead of waiting for garbage collection.
 * A 7½-minute song decodes to 170 MB, and browsers (WebKit on iPhone in particular) take a long time to collect it; changing songs meanwhile stacks two copies.
 * Method: "transfer" these buffers into a message channel that is closed immediately; after the transfer the original arrays are empty, and closing the channel frees the memory on the spot.
 * The arrays cannot be read afterwards (their length becomes 0). Environments without transfer do nothing and wait for garbage collection
 */
export function releaseBuffers(channels) {
  try {
    const bufs = [...new Set((channels || []).map((c) => c && c.buffer))].filter((b) => b && b.byteLength > 0);
    if (!bufs.length || typeof MessageChannel !== "function") return;
    const mc = new MessageChannel();
    mc.port1.postMessage(null, bufs);
    mc.port1.close(); mc.port2.close();
  } catch { /* transfer not allowed (shared memory and the like): leave it to garbage collection */ }
}

/** regroup peaks into n bars (each takes the maximum of its range) */
export function barsFromPeaks(peaks, n) {
  const out = new Float32Array(n);
  if (!peaks || !peaks.length) return out;
  const per = peaks.length / n;
  for (let i = 0; i < n; i++) {
    const s = Math.floor(i * per), e = Math.max(s + 1, Math.floor((i + 1) * per));
    let m = 0;
    for (let k = s; k < e && k < peaks.length; k++) if (peaks[k] > m) m = peaks[k];
    out[i] = m;
  }
  return out;
}

// ---------------------------------------------------------------- EQ, balance (playback uses Web Audio filters, export the same formulas below)

/** biquad coefficients for one EQ band (R. Bristow-Johnson's "Audio EQ Cookbook" formulas, matching Web Audio's BiquadFilterNode). type: lowshelf / peaking / highshelf */
export function biquadCoeffs(type, freq, gainDb, sampleRate, q = EQ_Q) {
  const A = Math.pow(10, gainDb / 40), w0 = (2 * Math.PI * Math.min(freq, sampleRate * 0.45)) / sampleRate, cw = Math.cos(w0), sw = Math.sin(w0);
  let b0, b1, b2, a0, a1, a2;
  if (type === "peaking") {
    const alpha = sw / (2 * q);
    b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A;
  } else {
    const alpha = (sw / 2) * Math.SQRT2, k = 2 * Math.sqrt(A) * alpha;          // shelves: slope S = 1
    if (type === "lowshelf") {
      b0 = A * (A + 1 - (A - 1) * cw + k); b1 = 2 * A * (A - 1 - (A + 1) * cw); b2 = A * (A + 1 - (A - 1) * cw - k);
      a0 = A + 1 + (A - 1) * cw + k; a1 = -2 * (A - 1 + (A + 1) * cw); a2 = A + 1 + (A - 1) * cw - k;
    } else {
      b0 = A * (A + 1 + (A - 1) * cw + k); b1 = -2 * A * (A - 1 + (A + 1) * cw); b2 = A * (A + 1 + (A - 1) * cw - k);
      a0 = A + 1 - (A - 1) * cw + k; a1 = 2 * (A - 1 - (A + 1) * cw); a2 = A + 1 - (A - 1) * cw - k;
    }
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}
/** which filter type band i is */
export const eqType = (i, n = EQ_FREQS.length) => (i === 0 ? "lowshelf" : i === n - 1 ? "highshelf" : "peaking");
/** when boosting, first lower the overall level a little (0.6 × the largest boost), or heavily mastered songs clip as soon as they are boosted. Returns dB (≤ 0) */
export const eqPreamp = (gains) => -0.6 * Math.max(0, ...gains);
/** balance → gains for the two channels: turning towards one side lowers the other, this side stays the same */
export const balanceGains = (b) => ({ left: b > 0 ? 1 - Math.min(1, b) : 1, right: b < 0 ? 1 + Math.max(-1, b) : 1 });
/** A per-sample soft-limit curve: unchanged below 0.95, then approaching 1 gradually. The output chain does not use it (applyOutputChain says why); the unit tests check its shape */
export function softLimit(x) {
  const a = Math.abs(x), T = 0.95;
  if (a <= T) return x;
  const y = T + (1 - T) * Math.tanh((a - T) / (1 - T));
  return x < 0 ? -y : y;
}
/**
 * Offline version of the playback chain's EQ → balance → final limiter, modifying channels ([L, R]) in place: the same formulas as the Web Audio chain.
 * Export does not call it (it streams through stems/stem-stream.js); the unit tests use it to check the EQ and balance formulas.
 * eq = { on, gains, freqs (default: the 5-band frequencies), q }; balance = -1..1.
 * No per-sample soft limiter (softLimit): its knee is narrow, so after an EQ boost everything over 1 is effectively clipped flat (distortion);
 * it uses the same look-ahead limiter as the playback thread (lowering the overall level without clipping the waveform). With the EQ off only the balance is applied (the signal was limited earlier).
 */
export function applyOutputChain(channels, sampleRate, { eq = null, balance = 0 } = {}) {
  const on = !!(eq && eq.on && eq.gains.some((g) => g !== 0));
  const pre = on ? Math.pow(10, eqPreamp(eq.gains) / 20) : 1;
  const bal = balanceGains(balance);
  channels.forEach((x, c) => {
    if (on) {
      for (let i = 0; i < eq.gains.length; i++) {
        if (!eq.gains[i]) continue;
        const k = biquadCoeffs(eqType(i, eq.gains.length), (eq.freqs || EQ_FREQS)[i], eq.gains[i], sampleRate, eq.q || EQ_Q);
        let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
        for (let n = 0; n < x.length; n++) {
          const v = x[n], y = k.b0 * v + k.b1 * x1 + k.b2 * x2 - k.a1 * y1 - k.a2 * y2;
          x2 = x1; x1 = v; y2 = y1; y1 = y; x[n] = y;
        }
      }
    }
    const g = pre * (c === 0 ? bal.left : bal.right);
    if (g !== 1) for (let n = 0; n < x.length; n++) x[n] *= g;
  });
  if (on) limitAligned(channels, sampleRate, OUT_LIMIT);
  return channels;
}

// ---------------------------------------------------------------- metronome

/**
 * Can the per-beat grid be trusted: if its deviation from the straight grid (median over the 16 beats around each beat) changes by more than MAP_SLIP beats within any 4 beats,
 * it has lost track (locked onto the off-beat, or dropped a beat in a fill), not a real tempo change; such a table is worse than the straight grid.
 * Tracks that really drift (live bands) deviate gradually. Of 160 songs, 27 were detected as "drifting": 9 drift gradually and the other 18 jump by half a beat to a beat
 * (electronic tracks that actually have a constant tempo).
 * beats: the time of beat k in seconds; anchor / bpm: the straight grid. Returns true = use the table
 */
export const MAP_SLIP = 0.18;
export function mapIsSmooth(beats, anchor, bpm) {
  if (!beats || beats.length < 32 || !(bpm > 0)) return false;
  const L = 60 / bpm, n = beats.length, dev = new Float64Array(n);
  for (let k = 0; k < n; k++) dev[k] = beats[k] - (anchor + k * L);
  const sm = new Float64Array(n), win = [];
  for (let k = 0; k < n; k++) {
    win.length = 0;
    for (let j = Math.max(0, k - 8); j < Math.min(n, k + 8); j++) win.push(dev[j]);
    win.sort((a, b) => a - b); sm[k] = win[win.length >> 1];
  }
  for (let k = 0; k + 4 < n; k++) if (Math.abs(sm[k + 4] - sm[k]) > MAP_SLIP * L) return false;
  return true;
}

// Where the beats are: two kinds of grid, both understood by the three functions below.
//   straight grid: grid = { bpm, anchor (time of the first beat in seconds), beatsPerBar, barOffset (which beat starts a bar, null if not detected) }
//   per-beat grid: additionally beats (the time of beat k in seconds, numbered like the straight grid) and mapBpm (the BPM when the table was measured).
//     For tracks whose tempo drifts slowly (live recordings, old songs without a click track), found beat by beat during analysis; a straight grid drifts further and further off in such songs (more than a second off was measured).
//     When sync folds the BPM by half / double (grid.bpm = mapBpm × 2 or ÷ 2): beat k is beat k ÷ factor in the table, with in-between beats interpolated from their neighbours.
// Times are on the song's own timeline (seconds); converting to the sound-card clock after tempo changes is metronome.js's job. offset = this song's manual offset (seconds).
const hasMap = (grid) => !!(grid && grid.beats && grid.beats.length >= 2 && grid.mapBpm > 0);
/** per-beat grid: the time of table beat j (may be fractional); beyond both ends, extrapolated with the spacing of the end beats */
function mapTime(beats, j) {
  const n = beats.length;
  if (j <= 0) return beats[0] + j * (beats[1] - beats[0]);
  if (j >= n - 1) return beats[n - 1] + (j - (n - 1)) * (beats[n - 1] - beats[n - 2]);
  const i = Math.floor(j), u = j - i;
  return beats[i] + u * (beats[i + 1] - beats[i]);
}
/** the reverse: which table beat (fractional) second t is */
function mapIndex(beats, t) {
  const n = beats.length;
  if (t <= beats[0]) return (t - beats[0]) / (beats[1] - beats[0]);
  if (t >= beats[n - 1]) return n - 1 + (t - beats[n - 1]) / (beats[n - 1] - beats[n - 2]);
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (beats[m] <= t) lo = m; else hi = m; }
  return lo + (t - beats[lo]) / (beats[hi] - beats[lo]);
}
/** the time of beat k (may be fractional), without the offset */
function beatTime(grid, k) {
  if (hasMap(grid)) return mapTime(grid.beats, k / (grid.bpm / grid.mapBpm));
  return (grid.anchor || 0) + k * (60 / grid.bpm);
}
/** which beat (fractional) second t (without the offset) is */
function beatIndex(grid, t) {
  if (hasMap(grid)) return mapIndex(grid.beats, t) * (grid.bpm / grid.mapBpm);
  return (t - (grid.anchor || 0)) / (60 / grid.bpm);
}

/**
 * The beats within [from, to) of the song.
 * @returns {{ time, accent }[]}  accent = whether it is the first beat of a bar
 */
export function beatsBetween(grid, from, to, offset = 0) {
  const out = [];
  if (!grid || !(grid.bpm > 0) || !(to > from)) return out;
  const per = grid.beatsPerBar || 4;
  let k = Math.ceil(beatIndex(grid, from - offset) - 1e-9);
  for (let tries = 0; out.length < 64 && tries < 4096; k++, tries++) {      // bounded: a grid that never reaches `to` must not hold the thread
    const time = beatTime(grid, k) + offset;
    if (!Number.isFinite(time) || time >= to) break;                     // a broken per-beat table (two beats at the same time) gives NaN: do not schedule
    if (time < 0) continue;
    out.push({ time, accent: grid.barOffset != null && ((((k - grid.barOffset) % per) + per) % per) === 0 });
  }
  return out;
}

/** which beat the song is on at pos and how far into it (0..1). null without a BPM */
export function beatPhase(grid, pos, offset = 0) {
  if (!grid || !(grid.bpm > 0) || !Number.isFinite(pos)) return null;
  const x = beatIndex(grid, pos - offset), beat = Math.floor(x);
  return { beat, phase: x - beat };
}
/**
 * The user says "now (pos seconds into the song) is beat one": move the nearest beat exactly onto pos and treat it as the first beat of a bar.
 * @returns {{ offset (seconds, -half a beat..half a beat), barOffset }} or null
 */
export function firstBeatAt(grid, pos) {
  if (!grid || !(grid.bpm > 0) || !Number.isFinite(pos)) return null;
  const per = grid.beatsPerBar || 4, k = Math.round(beatIndex(grid, pos));
  return { offset: pos - beatTime(grid, k), barOffset: ((k % per) + per) % per };
}

// ---------------------------------------------------------------- song list: search, filter, sort

/**
 * Which songs the list shows and in what order. Only the viewing order and filter; tracks is not changed.
 * query: searched in title, artist and file name (case-insensitive, every space-separated word must match); bpmMin / bpmMax: only songs with a BPM in this range (songs without a BPM are left out);
 * dir: only songs in this folder (null = any folder); deep = false only those directly in it, true includes subfolders;
 * sortBy / desc: sort order (default = the original order of tracks).
 */
export function viewTracks(tracks, { query = "", bpmMin = null, bpmMax = null, dir = null, deep = false, sortBy = "default", desc = false } = {}) {
  const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  let out = tracks.filter((t) => {
    if (dir != null && !(deep ? inFolder(t.dir, dir) : (t.dir || "") === dir)) return false;
    if (bpmMin != null || bpmMax != null) {
      if (!(t.bpm > 0)) return false;
      if (bpmMin != null && t.bpm < bpmMin) return false;
      if (bpmMax != null && t.bpm > bpmMax) return false;
    }
    if (words.length) {
      const hay = `${t.title || ""} ${t.artist || ""} ${t.path || ""}`.toLowerCase();
      for (const w of words) if (!hay.includes(w)) return false;
    }
    return true;
  });
  if (sortBy !== "default") {
    const text = (k) => (a, b) => String(a[k] || "").localeCompare(String(b[k] || ""), undefined, { numeric: true, sensitivity: "base" });
    const num = (f) => (a, b) => { const x = f(a), y = f(b); return (x == null) - (y == null) || (x ?? 0) - (y ?? 0); };   // songs without a value go last
    const cmp = { title: text("title"), artist: text("artist"), bpm: num((t) => (t.bpm > 0 ? t.bpm : null)), duration: num((t) => (t.duration > 0 ? t.duration : null)),
      mtime: num((t) => (t.file && t.file.lastModified) || null) }[sortBy];
    if (cmp) out = out.map((t, i) => [t, i]).sort((a, b) => cmp(a[0], b[0]) || a[1] - b[1]).map((x) => x[0]);
  }
  if (desc) {
    if (sortBy === "bpm" || sortBy === "duration" || sortBy === "mtime") {                 // in descending order, songs without a value still go last
      const has = (t) => (sortBy === "mtime" ? !!(t.file && t.file.lastModified) : t[sortBy] > 0);
      out = [...out.filter(has).reverse(), ...out.filter((t) => !has(t))];
    } else out = out.reverse();
  }
  return out;
}

// ---------------------------------------------------------------- song list: folders

/** whether folder d is dir itself or inside it ("" = the top level, everything is inside it) */
export function inFolder(d, dir) {
  d = d || "";
  return !dir || d === dir || d.startsWith(`${dir}/`);
}
/** the outermost common folder of this batch of songs (usually the chosen folder itself): "M/a" and "M/b" → "M"; nothing in common → "" */
export function commonRoot(tracks) {
  let root = null;
  for (const t of tracks) {
    const parts = (t.dir || "").split("/");
    if (root == null) { root = parts; continue; }
    let n = 0;
    while (n < root.length && n < parts.length && root[n] === parts[n]) n++;
    root.length = n;
    if (!n) break;
  }
  return root ? root.join("/") : "";
}
/**
 * The subfolders one level below dir: [{ name, path, count (songs including deeper levels) }], sorted by name.
 * Songs placed directly in dir are not here (get them with viewTracks's dir).
 */
export function subfolders(tracks, dir = "") {
  const pre = dir ? `${dir}/` : "", map = new Map();
  for (const t of tracks) {
    const d = t.dir || "";
    if (d === dir || !inFolder(d, dir)) continue;
    const name = d.slice(pre.length).split("/")[0];
    let f = map.get(name);
    if (!f) map.set(name, (f = { name, path: pre + name, count: 0 }));
    f.count++;
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
}
/** parent folder ("a/b" → "a", "a" → "") */
export const parentDir = (dir) => { const i = (dir || "").lastIndexOf("/"); return i < 0 ? "" : dir.slice(0, i); };

// ---------------------------------------------------------------- background: squeeze cover colours into a range that suits the UI
// Covers come in every colour: used directly as a background some are glaringly bright, some swallow the text (a dark cover in light mode makes black text unreadable), some clash with the tint colour.
// So only the cover's "hue" is kept, and lightness and saturation are set by the current light or dark mode: always light and soft in light mode, always deep in dark mode.
// That way text colour just follows the mode, without guessing how bright the background is. The conversion is done in OKLCH (lightness and saturation match human perception).
// The OKLab matrices are Björn Ottosson's ("A perceptual color space for image processing", 2020, https://bottosson.github.io/posts/oklab/; public domain).
const lin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const gam = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
/** sRGB (0..255) → OKLCH: [lightness 0..1, chroma, hue (radians)] */
export function rgbToOklch([r, g, b]) {
  const R = lin(r / 255), G = lin(g / 255), B = lin(b / 255);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [L, Math.hypot(a, bb), Math.atan2(bb, a)];
}
/** OKLCH → sRGB (0..255, out-of-gamut components clamped) */
export function oklchToRgb([L, C, h]) {
  const a = C * Math.cos(h), b = C * Math.sin(h);
  const l = Math.pow(L + 0.3963377774 * a + 0.2158037573 * b, 3);
  const m = Math.pow(L - 0.1055613458 * a - 0.0638541728 * b, 3);
  const s = Math.pow(L - 0.0894841775 * a - 1.291485548 * b, 3);
  const R = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const G = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const B = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return [R, G, B].map((c) => Math.round(255 * Math.min(1, Math.max(0, gam(Math.min(1, Math.max(0, c)))))));
}
// Each mode's background lightness range and maximum saturation. Only a little of the cover's own light and dark is kept (the bright part of a cover is still a bit brighter), never leaving the range.
// Light mode has one more rule: the closer a colour is to grey, the more it is lifted towards white (grey: chroma below c counts as "greyish", lifted towards lightness to, by at most k);
// greys, beiges and browns squeezed to around 0.87 become a dirty grey-beige; lifted they become clean pearl and cream whites, while vivid covers are unaffected
export const AMBIENT_TONE = {
  light: { mid: 0.895, span: 0.1, lo: 0.85, hi: 0.955, chroma: 0.07, grey: { c: 0.09, to: 0.965, k: 0.7 } },
  dark: { mid: 0.29, span: 0.14, lo: 0.2, hi: 0.37, chroma: 0.115 },
};
/** one colour from a cover → a colour usable as the background in this mode (hue unchanged, lightness and chroma squeezed into range) */
export function ambientTone(rgb, light) {
  const t = light ? AMBIENT_TONE.light : AMBIENT_TONE.dark, [L, C, h] = rgbToOklch(rgb);
  let l = Math.min(t.hi, Math.max(t.lo, t.mid + (L - 0.5) * t.span));
  if (t.grey) l += (t.grey.to - l) * (1 - Math.min(1, C / t.grey.c)) * t.grey.k;
  return oklchToRgb([l, Math.min(C * 0.85, t.chroma), h]);
}
/**
 * a small image (RGBA pixels, size × size) → 5 colours: one for each corner + the average of the whole image.
 * vivid pixels weigh more in the average (otherwise everything averages to a muddy grey and you cannot tell which cover it was).
 */
export function coverColors(px, size) {
  const acc = Array.from({ length: 5 }, () => [0, 0, 0, 0]), half = size / 2;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = (y * size + x) * 4, r = px[i], g = px[i + 1], b = px[i + 2];
    const w = 0.15 + (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
    for (const q of [(y < half ? 0 : 2) + (x < half ? 0 : 1), 4]) { const a = acc[q]; a[0] += r * w; a[1] += g * w; a[2] += b * w; a[3] += w; }
  }
  return acc.map((a) => (a[3] ? [a[0] / a[3], a[1] / a[3], a[2] / a[3]] : [128, 128, 128]));
}
