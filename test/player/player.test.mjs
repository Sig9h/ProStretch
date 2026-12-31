// player.test.mjs — the browser-independent parts of ProStretch (player/): BPM sync multiplier, engine parameters, play order, settings, tag / cover parsing,
// and whether beat detection stays accurate at the player's low sample rates (22050 / 24000 Hz).
//   node test/player/player.test.mjs
import {
  lockRatio, engineParams, effectiveBpm, normalizeGain, playOrder, stepIndex, sanitizeSettings, DEFAULT_SETTINGS, waveStyleOf,
  speedToKnob, knobToSpeed, fmtTime, cacheKey, computePeaks, barsFromPeaks, PeakStream,
  modeFlags, PLAY_MODES, EQ_FREQS, biquadCoeffs, eqType, eqPreamp, balanceGains, softLimit, applyOutputChain, mapIsSmooth, flacAudioOnly, energyFromFlux, waveDrive, compConfig, COMP_PRESETS, beatsBetween, viewTracks, inFolder, commonRoot, subfolders, parentDir, rgbToOklch, oklchToRgb, ambientTone, coverColors, AMBIENT_TONE, beatPhase, firstBeatAt, EQ_PRESETS, needsPin, gridPin, sanitizePin, PIN_FIELDS,
} from "../../player/core.js";
import { limitAligned, OUT_LIMIT } from "../../engine/lookahead-limiter.js?v=1";
import { tagBpm } from "../../player/library/tags.js";
import { octaveDecision } from "../../analysis/tempo-octave.js";
import { OCTAVE_LINEAR } from "../../analysis/tempo-octave-model.js";
import fs from "node:fs";
import { t as tr, setLanguage, resolveLang, plural } from "../../player/platform/i18n.js";
import { readMeta, guessFromName } from "../../player/library/tags.js";
// aurora.js does not touch the browser at the top level (the theme it follows comes from theme.js, which has a stand-in where there is no matchMedia)
const { AURORA_BANDS, SUBS, LOBES, SAMPLE_HZ, REACH, PER_BEAT, withAlpha, bandPoints, lobeY, lobeAt, waveSpeed, softClip, Follower, rmsOf, AutoGain, OnsetDetector, spectralFlux } = await import("../../player/widgets/aurora.js");
import { detectBeatgrid } from "../../analysis/beat-detect.js";
import { FolderDb, relKey, parseLibrary, emptyLibrary } from "../../player/library/folder-db.js";
import { measureLoudness } from "../../analysis/loudness.js";
import { PagedSource, MemorySource } from "../../player/audio/paged-source.js";
import { SongPrefs, PREF_KEYS } from "../../player/library/song-prefs.js";
import { PlaySession, SESSION_KEEP, SESSION_LIVE } from "../../player/library/session.js";

let pass = 0, fail = 0; const failures = [];
function ok(name, cond, detail = "") {
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${name}${detail ? "  " + detail : ""}`);
  cond ? pass++ : (fail++, failures.push(name));
}
const near = (a, b, tol = 1e-3) => a != null && b != null && Math.abs(a - b) <= tol;
const section = (t) => console.log(`\n===== ${t} =====`);
const S = (o = {}) => ({ ...DEFAULT_SETTINGS, ...o });

section("BPM sync ratio");
{
  let r = lockRatio(90, 128);
  ok("90 → 128: straight ×1.42 (within 2/3..3/2, no folding)", near(r.ratio, 128 / 90) && r.fold === 1, `×${r.ratio.toFixed(3)}`);
  r = lockRatio(150, 128);
  ok("150 → 128: ×0.853", near(r.ratio, 128 / 150) && r.fold === 1);
  r = lockRatio(64, 128);
  ok("64 → 128: aligned as half-time notation, ×1 rather than ×2", near(r.ratio, 1) && r.fold === 2 && near(r.bpm, 128));
  r = lockRatio(75, 128);
  ok("75 → 128: computed as 150, ×0.853", near(r.ratio, 128 / 150) && r.fold === 2);
  r = lockRatio(200, 100);
  ok("200 → 100: computed as 100, ×1", near(r.ratio, 1) && r.fold === 0.5);
  r = lockRatio(174, 128);
  ok("174 → 128: ×0.74 is still in range, no folding", near(r.ratio, 128 / 174) && r.fold === 1);
  r = lockRatio(64, 128, { fold: false });
  ok("folding off: 64 → 128 is ×2", near(r.ratio, 2) && r.fold === 1);
  ok("no BPM: null", lockRatio(null, 128) === null && lockRatio(0, 128) === null && lockRatio(120, 0) === null);
}

section("engine parameters");
{
  let p = engineParams({ bpm: 90 }, S({ sync: false, speed: 1.2 }));
  ok("sync off: tempo = tempo knob", near(p.tempo, 1.2) && p.lock === null);
  p = engineParams({ bpm: 90 }, S({ sync: true, targetBpm: 128 }));
  ok("sync on: tempo = 128/90", near(p.tempo, 128 / 90));
  p = engineParams({ bpm: 90 }, S({ sync: true, targetBpm: 128, speed: 1.1 }));
  ok("sync on + tempo knob: the two multiply", near(p.tempo, (128 / 90) * 1.1));
  ok("BPM heard now = 128 × 1.1", near(effectiveBpm({ bpm: 90 }, S({ sync: true, targetBpm: 128, speed: 1.1 })), 140.8));
  ok("BPM heard with sync off = original BPM × tempo", near(effectiveBpm({ bpm: 120 }, S({ speed: 0.9 })), 108));
  ok("song without a measured BPM: with sync on it still plays at the tempo knob", near(engineParams({ bpm: null }, S({ sync: true, speed: 0.8 })).tempo, 0.8) && effectiveBpm({ bpm: null }, S()) === null);
  ok("no song: tempo = tempo knob", near(engineParams(null, S({ sync: true, speed: 1.5 })).tempo, 1.5));
  p = engineParams({ bpm: 40 }, S({ sync: true, targetBpm: 200, fold: false, speed: 2 }));
  ok("tempo clamped to the engine's range (≤ 4)", p.tempo === 4);
  p = engineParams({ bpm: 120 }, S({ pitch: 2.4, pitchStep: 1 }));
  ok("pitch as stored, whatever the knob's step: 2.4 stays 2.4", p.pitchSemitones === 2.4);
  p = engineParams({ bpm: 120 }, S({ pitch: 2.4, pitchStep: 0.1 }));
  ok("not rounded: 2.4", near(p.pitchSemitones, 2.4));
  p = engineParams({ bpm: 120 }, S({ vinyl: true, speed: 2 }));
  ok("tempo changes pitch too: ×2 → +12 semitones", near(p.pitchSemitones, 12));
  p = engineParams({ bpm: 100 }, S({ vinyl: true, sync: true, targetBpm: 125, pitch: -1 }));
  ok("tempo changes pitch too + sync + pitch knob: 12·log2(1.25) − 1", near(p.pitchSemitones, 12 * Math.log2(1.25) - 1));
  p = engineParams({ bpm: 120 }, S({ formantOn: true, formant: 3 }));
  ok("formant on: formantEnabled, shift 3, no preserve (at shift 0 the engine equals preserve)", p.formantEnabled && p.formantSt === 3 && p.formantPreserve === false);
  p = engineParams({ bpm: 120 }, S({ formantOn: false, formant: 3 }));
  ok("formant off: no processing, shift reset to zero", !p.formantEnabled && p.formantSt === 0);
}

section("volume levelling, play order, settings");
{
  ok("−8 LUFS turned down 5 dB", near(normalizeGain(-8), 10 ** (-5 / 20)));
  ok("−20 LUFS not turned up", normalizeGain(-20) === 1);
  ok("turned down at most 12 dB", near(normalizeGain(5), 10 ** (-12 / 20)));
  ok("loudness not measured: 1", normalizeGain(null) === 1 && normalizeGain(NaN) === 1);
  ok("in order: 0..n-1", playOrder(4).join() === "0,1,2,3");
  let seed = 7; const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const o = playOrder(50, { shuffle: true, first: 17, rand });
  ok("shuffle: a permutation, with the given song first", o.length === 50 && new Set(o).size === 50 && o[0] === 17 && o.join() !== playOrder(50).join());
  ok("next / previous", stepIndex([3, 1, 2], 1, 1) === 2 && stepIndex([3, 1, 2], 1, -1) === 3);
  ok("at the end: wraps when looping, null when not", stepIndex([3, 1, 2], 2, 1, true) === 3 && stepIndex([3, 1, 2], 2, 1, false) === null && stepIndex([3, 1, 2], 3, -1, false) === null);
  ok("not in the order: start from the first song; empty list null", stepIndex([3, 1, 2], 9, 1) === 3 && stepIndex([], 0, 1) === null);
  let s = sanitizeSettings({ targetBpm: 999, speed: "fast", pitch: -40, formant: NaN, sync: 1, junk: 5, mode: "shuffle", shuffle: true });
  ok("settings: clamped to range, defaults for wrong types, unknown keys dropped", s.targetBpm === 200 && s.speed === 1 && s.pitch === -12 && s.formant === 0 && s.sync === false && !("junk" in s) && s.mode === "shuffle" && !("shuffle" in s));
  s = sanitizeSettings({ pitch: -40, pitchRange: 24, pitchStep: 0, comp: "nuke", compMakeup: 99, compRatio: 0.2 });
  ok("settings: pitch range ±12 / ±24, step never 0; compressor clamped to a safe range", s.pitch === -24 && s.pitchRange === 24 && s.pitchStep === 0.01 && sanitizeSettings({ pitchRange: 18 }).pitchRange === 12 && s.comp === "medium" && s.compOn === false && s.compMakeup === 12 && s.compRatio === 1);
  ok("compressor: the three simple levels use tuned values, the detailed mode its own; off = no processing", compConfig(sanitizeSettings({ compOn: true, comp: "medium", compMakeup: 12 })).makeupDb === 3 && compConfig(sanitizeSettings({ compOn: true, comp: "custom", compMakeup: 9 })).makeupDb === 9 && compConfig(sanitizeSettings({ compOn: true })).on === true && compConfig(sanitizeSettings({})).on === false && Object.values(COMP_PRESETS).every((v) => v.compMakeup <= 6));
  ok("BPM in tags: accepts numbers, decimals and units, rejects what does not look like a BPM", tagBpm("128") === 128 && tagBpm("127,5") === 127.5 && tagBpm("140 BPM") === 140 && tagBpm(174) === 174 && tagBpm("0") === null && tagBpm("") === null && tagBpm("999") === null && tagBpm(undefined) === null);
  {
    const n = OCTAVE_LINEAR.mean.length, typical = OCTAVE_LINEAR.mean.slice();
    ok("octave correction: the model only handles too-slow songs and only doubles; out of range or with bad features nothing changes", OCTAVE_LINEAR.factors.join() === "1,2" && OCTAVE_LINEAR.below <= 120 && OCTAVE_LINEAR.threshold >= 0.5
      && octaveDecision(typical, OCTAVE_LINEAR.below + 1).factor === 1 && octaveDecision(typical.slice(1), 87).factor === 1 && [1, 2].includes(octaveDecision(typical, 87).factor) && n === OCTAVE_LINEAR.w[0].length);
  }
  {
    // a fake FLAC: file header + STREAMINFO (34 bytes) + a picture block (7 bytes, marked as the last block) + 5 bytes of "audio"
    const info = new Uint8Array(34).fill(7), pic = new Uint8Array(7).fill(9), audio = [0xff, 0xf8, 1, 2, 3];
    const file = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00, 0, 0, 34, ...info, 0x86, 0, 0, 7, ...pic, ...audio]);
    const bare = new Uint8Array(flacAudioOnly(file.buffer) || 0);
    ok("FLAC audio only: cover blocks removed, STREAMINFO marked as the last block, audio data unchanged", bare.length === 4 + 4 + 34 + 5 && bare[4] === 0x80 && bare[7] === 34 && bare[8] === 7 && Array.from(bare.subarray(42)).join() === audio.join());
    ok("FLAC audio only: not FLAC, or a block longer than the file, returns null", flacAudioOnly(new Uint8Array(64).buffer) === null && flacAudioOnly(new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00, 0xff, 0xff, 0xff, ...new Uint8Array(40)]).buffer) === null);
  }
  // measured average onset strength: piano version 1.21, ambient 1.13 / 1.55, orchestral 1.56, march 1.76; electronic 3.0–5.5
  ok("energy value: calm music is 0, electronic music near 1, linear in between", [1.13, 1.21, 1.55, 1.56].every((f) => energyFromFlux(f) === 0) && energyFromFlux(1.76) < 0.1 && energyFromFlux(3.0) > 0.5 && [4.1, 5.2, 5.5].every((f) => energyFromFlux(f) === 1) && energyFromFlux(NaN) === null && energyFromFlux(undefined) === null);
  ok("energy value → wave motion amount: quiet songs damped, energetic ones boosted; unknown or off leaves it unchanged", waveDrive(0) === 0.4 && waveDrive(1) === 1.25 && waveDrive(0.45) === 1 && waveDrive(0.2) > 0.6 && waveDrive(0.2) < 0.7 && waveDrive(0.7) > 1.1 && waveDrive(null) === 1 && waveDrive(0, false) === 1 && waveDrive(1, false) === 1);
  setLanguage("en");
  ok("UI language: English is the source text and is shown as written; so are song titles and the like", tr("Not Playing") === "Not Playing" && tr("12 songs") === "12 songs" && tr("test1 - test2") === "test1 - test2" && tr("") === "");
  ok("UI language: a native message from a Chinese system is translated to English, also inside an English sentence", tr("Cancelled") === "Cancelled" && tr("无法读取该文件夹：x") === "Unable to read this folder: x" && tr("无法找到该文件夹") === "Folder not found" && tr("Unable to open this folder: 无法读取该文件夹：x") === "Unable to open this folder: Unable to read this folder: x" && tr("保存失败：无法创建文件") === "Could not save: Cannot create the file");
  ok("UI language: counts take the singular for one", plural(1, "song") === "1 song" && plural(0, "song") === "0 songs" && plural(12, "song") === "12 songs");
  {
    // the same check for every key: no key is written twice (the earlier one would be silently lost)
    const src = fs.readFileSync(new URL("../../player/platform/i18n.js", import.meta.url), "utf8");
    const from = src.indexOf("\nconst ZH = {"), to = src.indexOf("\n};", from);
    const keys = [...src.slice(from, to).matchAll(/"((?:[^"\\]|\\.)*)"\s*:/g)].map((m) => m[1]);
    const dupes = keys.filter((k, i) => keys.indexOf(k) !== i);
    ok("UI language: no dictionary key is defined twice", keys.length > 300 && dupes.length === 0, dupes.join(", ") || `${keys.length} keys scanned`);
  }
  setLanguage("zh");
  ok("UI language: what is in the dictionary is translated, what is not (song titles and the like) stays as it is", tr("Not Playing") === "未在播放" && tr("Vocals") === "人声" && tr("Space") === "空格" && tr("Empty square") === "空位" && tr("test1 - test2") === "test1 - test2" && tr("128.0 BPM") === "128.0 BPM" && tr("") === "");
  ok("UI language: sentences with numbers / names are translated by template; an interface word filled in is translated too", tr("12 songs") === "12 首歌曲" && tr("1 song") === "1 首歌曲" && tr("3 / 65 songs") === "3 / 65 首歌曲" && tr("Unable to play: test2") === "无法播放：test2" && tr("Mode: Shuffle") === "当前模式：随机播放" && tr("+1 semitone") === "+1 半音" && tr("+2 semitones") === "+2 半音" && tr("1.25 s") === "1.25 秒");
  ok("UI language: a number placeholder takes numbers only, so a sentence that merely ends like a template is left alone", tr("Took 12.3 s") === "Took 12.3 s" && tr("Took") === "用时" && tr("All songs") === "All songs");
  ok("UI language: a song or folder name filled into a sentence is user content and stays as written, even when it is a dictionary word", tr("Back to “Vocals”") === "返回「Vocals」" && tr("Unable to play: Vocals") === "无法播放：Vocals" && tr("Open last folder: All Songs") === "打开上次使用的文件夹：All Songs" && tr("Delete $& Other") === "删除 $& Other" && tr("Back to All Songs") === "返回全部歌曲");
  ok("UI language: segments joined by · are translated separately", tr("65 songs · BPM 3/65") === "65 首歌曲 · 分析进度 3/65" && tr("Tap Tempo · 6 taps") === "点击测速 · 已点击 6 次" && tr("In use: manual value · detected value 105 · file tag value 210") === "当前使用：手动设定值 · 检测值 105 · 文件标签 210");
  ok("UI language: messages from scripts and native plugins are translated, also inside a sentence", tr("Cancelled") === "已取消" && tr("File too large to analyze") === "文件过大，已跳过分析" && tr("Unable to read this folder: x") === "无法读取该文件夹：x" && tr("Unable to open this folder: Unable to read this folder: x") === "无法打开该文件夹：无法读取该文件夹：x" && tr("Export failed: Unable to write: x") === "导出失败：无法写入：x" && tr("Native plugin X is missing") === "缺少原生插件 X");
  {
    // a word that is another word in Chinese depending on its place: the element it is shown in decides
    const inside = (sel) => ({ closest: (s) => (s.split(", ").includes(sel) ? {} : null) });
    ok("UI language: the same English word reads by its place (theme / compressor, stem / equalizer, mode name / short label, balance marks)", tr("Light") === "浅色" && tr("Light", inside("#compPresets")) === "轻度" && tr("Light", inside(".st-pick")) === "轻度" && tr("Bass") === "贝斯" && tr("Bass", inside("#eqPresets")) === "低音增强" && tr("Shuffle") === "随机播放" && tr("Shuffle", inside("#modeLabel")) === "随机" && tr("None", inside(".md-empty")) === "无" && tr("C") === "C" && tr("C", inside("#balance")) === "中" && tr("Medium") === "中度");
  }
  ok("UI language: Chinese is shown as is; auto follows the system, unknown options count as auto", tr("未在播放") === "未在播放" && ["zh", "en"].includes(resolveLang("auto")) && resolveLang("en") === "en" && resolveLang("xx") === resolveLang("auto"));
  ok("settings: null → defaults", JSON.stringify(sanitizeSettings(null)) === JSON.stringify(DEFAULT_SETTINGS));
  ok("tempo knob: centre ×1, far left ×0.05, far right ×4, conversions agree both ways", knobToSpeed(0) === 1 && near(knobToSpeed(-1), 0.05) && near(knobToSpeed(1), 4) && near(speedToKnob(1.5), Math.pow(Math.log2(1.5) / 2, 0.6)) && speedToKnob(0.79, 0.15) < -0.25 && near(speedToKnob(0.05), -1) && [0.05, 0.1, 0.25, 0.5, 0.8, 1, 2, 3.3, 4].every((v) => near(knobToSpeed(speedToKnob(v)), v, 1e-9)) && speedToKnob(0.5) < 0 && speedToKnob(0.5) > speedToKnob(0.25));
  {
    // the EQ's detailed mode (10 bands)
    const C = await import("../../player/core.js");
    const ex = C.expandEq([6, 3, 0, 0, 0]);
    ok("equaliser detailed mode: 10 bands, 5-band presets interpolated by frequency (the ends take the end values, rounded to 0.5 dB, flat stays flat)",
      C.EQ_FULL_FREQS.length === 10 && ex.length === 10 && ex[0] === 6 && ex[1] === 6 && ex[9] === 0 && ex.every((g) => g * 2 === Math.round(g * 2)) && ex[2] < 6 && ex[2] > 3 && C.expandEq([0, 0, 0, 0, 0]).every((g) => g === 0), ex.join(" "));
    const a = C.eqSpec({ eqMode: "full", eq: [1, 0, 0, 0, 0], eqFull: [0, 0, 0, 0, 0, 3, 0, 0, 0, 0] }), b = C.eqSpec({ eqMode: "simple", eq: [1, 0, 0, 0, 0], eqFull: [] });
    ok("equaliser: which set is used depends on the mode (detailed = 10 bands, Q 1.41; simple = 5 bands)", a.full && a.freqs.length === 10 && a.gains[5] === 3 && a.q === C.EQ_FULL_Q && !b.full && b.freqs.length === 5 && b.gains[0] === 1);
    // the offline chain (for export): only the 1 kHz band of the 10 raised by 6 dB; a 1 kHz sine gets louder (minus the 3.6 dB overall reduction first, about 2.4 dB net), a 100 Hz one is only reduced by the overall 3.6 dB
    const SR = 48000, tone = (f) => { const x = new Float32Array(SR); for (let n = 0; n < SR; n++) x[n] = 0.1 * Math.sin(2 * Math.PI * f * n / SR); return x; };
    const rmsDb = (x) => { let e = 0; for (let n = SR / 2; n < SR; n++) e += x[n] * x[n]; return 10 * Math.log10(e / (SR / 2)); };
    const gain = (f) => { const x = tone(f), before = rmsDb(x); C.applyOutputChain([x], SR, { eq: { on: true, gains: [0, 0, 0, 0, 0, 6, 0, 0, 0, 0], freqs: C.EQ_FULL_FREQS, q: C.EQ_FULL_Q } }); return rmsDb(x) - before; };
    const g1k = gain(1000), g100 = gain(100);
    ok("equaliser detailed mode: offline processing changes only that band (1 kHz net about +2.4 dB, 100 Hz just the overall −3.6 dB)", Math.abs(g1k - 2.4) < 0.3 && Math.abs(g100 + 3.6) < 0.3, `1 kHz ${g1k.toFixed(2)} dB, 100 Hz ${g100.toFixed(2)} dB`);
  }
  ok("time format", fmtTime(0) === "0:00" && fmtTime(61.9) === "1:01" && fmtTime(NaN) === "0:00");
  ok("cache key includes path, size and modification time", cacheKey({ name: "a.mp3", webkitRelativePath: "x/a.mp3", size: 10, lastModified: 5 }) === "x/a.mp3|10|5");
}

section("waveform (progress bar)");
{
  // first half quiet (0.1), second half loud (0.8)
  const n = 48000, L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { const a = i < n / 2 ? 0.1 : 0.8; L[i] = R[i] = a * Math.sin(i * 0.05); }
  const p = computePeaks([L, R], 100);
  ok("length = bins, maximum normalised to 1", p.length === 100 && near(Math.max(...p), 1, 0.01));
  ok("the quiet half is lower than the loud half but visible (^0.8 after RMS)", p[10] > 0.12 && p[10] < 0.3 && p[90] > 0.95, `${p[10].toFixed(2)} / ${p[90].toFixed(2)}`);
  ok("all silence: all 0, no NaN", computePeaks([new Float32Array(1000)], 10).every((x) => x === 0));
  ok("empty input: all 0", computePeaks([], 8).length === 8 && computePeaks(null, 8).every((x) => x === 0));
  const b = barsFromPeaks(p, 10);
  ok("regrouped into 10 bars: each takes the maximum", b.length === 10 && near(b[9], Math.max(...p.slice(90)), 1e-6) && b[0] < b[9]);
  ok("more bars than peaks works too", barsFromPeaks(new Float32Array([0.5, 1]), 5).length === 5);
}

section("colour wave (spectrum area)");
{
  ok("three bands (blue, pink, cyan) from low to high, end to end", AURORA_BANDS.length === 3 && AURORA_BANDS.every((b, i) => i === 0 || b[0] === AURORA_BANDS[i - 1][1]));
  // sub-bands: energy at 30–45 Hz (the lowest part of the bass band) only lands in the bass's first sub-band
  const freq = new Uint8Array(1024), sr = 48000, hz = (f) => Math.round((f / (sr / 2)) * 1024);
  for (let i = hz(30); i <= hz(45); i++) freq[i] = 220;
  const bp = bandPoints(freq, sr, AURORA_BANDS[0]), hi = bandPoints(freq, sr, AURORA_BANDS[2]);
  ok("sub-bands: only the first low sub-band has energy; the highs are all 0", bp.length === SUBS && bp[0] > 0.5 && bp[SUBS - 1] < 0.1 && hi.every((v) => v === 0), Array.from(bp, (v) => v.toFixed(2)).join(" "));
  // lobe layout: 4 per colour, every sub-band followed by at least one lobe; widths and heights all differ (not a row of identical segments)
  const perColor = [0, 1, 2].map((c) => LOBES.filter((l) => l.c === c));
  ok("4 lobes per colour (12 in all), every sub-band has lobes following it", perColor.every((ls) => ls.length === 4 && new Set(ls.map((l) => l.sub)).size === SUBS));
  ok("lobes vary in width, the widest at least twice the narrowest", new Set(LOBES.map((l) => l.w)).size >= 8 && Math.max(...LOBES.map((l) => l.w)) >= 2 * Math.min(...LOBES.map((l) => l.w)));
  // at any time, the middle of the screen (±0.45) has at least one lobe of each colour: only then can white form in the middle
  let always = true;
  for (let pos = 0; pos < 2 * REACH; pos += 0.01) for (const ls of perColor) if (!ls.some((l) => Math.abs(lobeAt(l, pos).x) < 0.45)) always = false;
  ok("wherever they are, the middle of the screen always has at least one lobe of each of the three colours (so a white core can form)", always);
  // lobe shape: highest at the centre, 0 beyond the half-width, symmetric, closing smoothly to 0 at both ends
  ok("lobe: highest at the centre, 0 beyond the half-width, symmetric", near(lobeY(0.2, 0.2, 0.3), 1) && lobeY(0.51, 0.2, 0.3) === 0 && lobeY(-0.11, 0.2, 0.3) === 0 && near(lobeY(0.05, 0.2, 0.3), lobeY(0.35, 0.2, 0.3)));
  let jumps = 0, py = lobeY(-1, 0, 0.9);
  for (let u = -0.995; u <= 1; u += 0.005) { const y = lobeY(u, 0, 0.9); jumps = Math.max(jumps, Math.abs(y - py)); py = y; }
  ok("lobe: streamlined (no sharp corners, no jumps), long thin ends (under 4% at 10% from the edge)", jumps < 0.02 && lobeY(0.81, 0, 0.9) < 0.04, `largest jump ${jumps.toFixed(3)}`);
  // left to right only: positions only grow; leaving on the right wraps to the left, and that jump happens off-screen (height factor 0)
  let backward = 0, visibleJump = 0, edgeEnv = 0, midEnv = 0;
  for (const l of LOBES) {
    let prev = lobeAt(l, 0);
    for (let pos = 0.002; pos < 4 * REACH; pos += 0.002) {
      const at = lobeAt(l, pos);
      if (at.x < prev.x) { backward++; if (at.x > -1 || prev.x < 1 || at.env > 0 || prev.env > 0) visibleJump++; }
      if (Math.abs(at.x) >= 1.05) edgeEnv = Math.max(edgeEnv, at.env);
      if (Math.abs(at.x) < 0.01) midEnv = Math.max(midEnv, at.env);
      prev = at;
    }
  }
  ok("lobes only move right: each lobe turns back only twice in two rounds, both off screen and unseen", backward === LOBES.length * 2 && visibleJump === 0, `turned back ${backward} times, ${visibleJump} visible`);
  ok("grows coming in from the left, highest in the middle, shrinks to the right: height factor 1 in the middle, 0 at the screen edges", near(midEnv, 1, 0.01) && edgeEnv === 0 && lobeAt(LOBES[0], 0).env <= 1);
  // speed follows the BPM: proportional; 120 when the BPM is unknown; blue slowest, teal fastest; a little faster when a drum hit arrives (at most +50%)
  ok("speed proportional to BPM: 160 is twice 80; 120 when the BPM is unknown", near(waveSpeed(160, 1) / waveSpeed(80, 1), 2, 1e-9) && waveSpeed(null, 1) === waveSpeed(120, 1) && waveSpeed(0, 0) === waveSpeed(120, 0));
  ok("a fixed distance per beat: at 128 BPM each colour moves its per-beat distance × 128 / 60 per second (half screen widths); blue < pink < cyan", near(waveSpeed(128, 0), PER_BEAT[0] * 128 / 60, 1e-9) && waveSpeed(128, 0) < waveSpeed(128, 1) && waveSpeed(128, 1) < waveSpeed(128, 2), `${waveSpeed(128, 0).toFixed(3)} / ${waveSpeed(128, 2).toFixed(3)}`);
  ok("a little faster right on a drum hit: at most +50%, back to the original speed once the push has passed", near(waveSpeed(128, 0, 1) / waveSpeed(128, 0, 0), 1.5, 1e-9) && waveSpeed(128, 0, 0.2) > waveSpeed(128, 0) && waveSpeed(128, 0, 5) === waveSpeed(128, 0, 1));
  // sampling and smoothing: 15 samples a second; a step input glides (no jumps, no overshoot), rising faster than falling
  const fo = new Follower(0); let prevV = 0, maxStep = 0, over = false, t90 = 0;
  for (let k = 1; k <= 60; k++) { const v = fo.push(1, 1 / 60); maxStep = Math.max(maxStep, v - prevV); if (v > 1.0001) over = true; if (!t90 && v >= 0.9) t90 = k / 60; prevV = v; }
  let t10 = 0; for (let k = 1; k <= 120; k++) { const v = fo.push(0, 1 / 60); if (!t10 && v <= 0.1) t10 = k / 60; }
  ok("samples the sound 15 times a second; smoothing: at most 16% per frame, no overshoot, 90% within 0.25 s, falling more slowly", SAMPLE_HZ === 15 && maxStep < 0.16 && !over && t90 > 0.08 && t90 < 0.25 && t10 > t90 * 2, `at most ${(maxStep * 100).toFixed(0)}% per frame, rise ${t90.toFixed(2)} s, fall ${t10.toFixed(2)} s`);
  ok("soft clipping: small values almost unchanged, large ones close to 1 but never above, monotonic", near(softClip(0.3), 0.3, 0.01) && softClip(1) < 0.8 && softClip(3) < 1 && softClip(3) > softClip(1) && softClip(-1) === 0);
  // accents: none while steady; a sudden large rise triggers one; no repeat within 120 ms
  const od = new OnsetDetector(); let hits = 0;
  for (let i = 0; i < 120; i++) hits += od.push(0.01 + 0.002 * Math.sin(i), 0.016) > 0 ? 1 : 0;
  const strong = od.push(0.08, 0.016), again = od.push(0.09, 0.016);
  ok("accent detection: no trigger while steady, triggers on a sudden big rise, does not repeat right after", hits === 0 && strong > 0.5 && again === 0, `${hits} triggers while steady, accent strength ${strong.toFixed(2)}`);
  const a = new Uint8Array(512), b = new Uint8Array(512).fill(10);
  ok("flux: only the rising part counts", spectralFlux(b, a, 48000) > 0 && spectralFlux(a, b, 48000) === 0);
  const sine = new Float32Array(1000).map((_, i) => 0.5 * Math.sin(i * 0.1));
  ok("RMS: sine 0.5 → 0.354", near(rmsOf(sine), 0.5 / Math.SQRT2, 0.01) && rmsOf(null) === 0);
  const g = new AutoGain(3, 0.015);
  let v = 0; for (let i = 0; i < 100; i++) v = g.push(0.2, 0.016);
  const steady = v;
  const outs = []; for (let i = 0; i < 300; i++) outs.push(g.push(0.2 + 0.02 * Math.sin(i * 0.8), 0.016));
  const spread = Math.max(...outs.slice(100)) - Math.min(...outs.slice(100));
  for (let i = 0; i < 30; i++) v = g.push(0.05, 0.016);
  ok("automatic gain: constantly equally loud → not maxed out; ±10% swings are spread out; suddenly quieter → clearly smaller", steady > 0.25 && steady < 0.5 && spread > 0.5 && v < 0.3, `${steady.toFixed(2)}, swing ${spread.toFixed(2)}, after getting quieter ${v.toFixed(2)}`);
  ok("colour with alpha", withAlpha("#ff375f", 0.5) === "rgba(255, 55, 95, 0.5)" && withAlpha("red", 0.5) === "red");
}

section("haptic feedback");
{
  const { haptic, HAPTIC_PATTERNS, valueFeel } = await import("../../player/platform/haptics.js");
  const dur = (p) => (Array.isArray(p) ? p.reduce((x, y) => x + y, 0) : p);
  ok("strength from light to heavy: tick < light < medium; environments without a vibration motor (Node, computers) do nothing and do not fail", dur(HAPTIC_PATTERNS.tick) < dur(HAPTIC_PATTERNS.light) && dur(HAPTIC_PATTERNS.light) < dur(HAPTIC_PATTERNS.medium) && dur(HAPTIC_PATTERNS.medium) <= 20 && haptic("light") === false && haptic("no such kind") === false);
  // haptics while dragging values (Apple's categories): passing a step = selection; landing in a detent or hitting an end = a rigid impact (heavier at the end)
  const F = (a, b, o) => { const f = valueFeel(a, b, o); return f ? `${f.kind}:${f.intensity}` : null; };
  const pitch = { tick: 1, detent: 0, min: -12, max: 12 };
  ok("moving within a step: no haptic; passing a step: selection", F(2.2, 2.6, pitch) === null && F(2.6, 3.1, pitch) === "selection:1" && F(-0.4, -1.2, pitch) === "selection:1");
  ok("landing in the detent (0): a rigid tap, lighter than an end; leaving the detent does not count", F(0.5, 0, pitch) === "rigid:0.7" && F(-1, 0, pitch) === "rigid:0.7" && F(0, 0.5, pitch) === null);
  ok("dragging fast through the detent without stopping: counts as passing a step", F(-0.5, 0.5, pitch) === "selection:1");
  ok("turning to an end: a rigid tap at full strength; turning further at the end: none", F(11.5, 12, pitch) === "rigid:1" && F(-11, -12, pitch) === "rigid:1" && F(12, 12, pitch) === null);
  ok("no change, or not a number: none", F(1, 1, pitch) === null && F(NaN, 1, pitch) === null && F(1, 2, {}) === null);
  ok("every haptic has a duration (for Android web pages); notifications are groups of several pulses", ["selection", "soft", "light", "rigid", "medium", "heavy"].every((k) => HAPTIC_PATTERNS[k] > 0) && ["success", "warning", "error"].every((k) => Array.isArray(HAPTIC_PATTERNS[k])));
  {
    const { sideStripOf } = await import("../../player/core.js");
    ok("side system strip: foldables (right 84, left 0) count; an ordinary iPhone in landscape (62 each side), portrait, and no data do not", sideStripOf({ left: 0, right: 84, top: 0, bottom: 34 }) === "r" && sideStripOf({ left: 84, right: 0 }) === "l" && sideStripOf({ left: 62, right: 62, top: 0, bottom: 21 }) === "" && sideStripOf({ left: 0, right: 0, top: 62, bottom: 34 }) === "" && sideStripOf(null) === "" && sideStripOf({ left: 59, right: 0 }) === "");
  }
  // knobs: slow drags fine-tune, fast swipes go far
  const { dragGain, dragDelta, edgeRate, lockAxis } = await import("../../player/widgets/knob.js");
  ok("knob locks its direction at the start: jitter does not count; straight left / right and straight up / down each lock their own; up-right and down-left lock whichever is larger", lockAxis(3, -4) === null && lockAxis(12, 0) === "x" && lockAxis(0, -12) === "y" && lockAxis(0, 12) === "y" && lockAxis(10, -6) === "x" && lockAxis(6, -10) === "y" && lockAxis(-6, 10) === "y");
  ok("knob locks its direction at the start: up-left / down-right point opposite ways, so it waits while they are close and takes the larger once far enough", lockAxis(-10, -9) === null && lockAxis(-15, -9) === "x" && lockAxis(-9, -15) === "y" && lockAxis(10, 9) === null && lockAxis(25, 22) === "x" && lockAxis(22, 25) === "y");
  ok("knob locked vertical: up increases, down decreases, diagonal drags count the actual distance; pure left / right does not count", Math.abs(dragDelta(3, -4, "y") - 5) < 1e-9 && Math.abs(dragDelta(-3, 4, "y") + 5) < 1e-9 && dragDelta(9, 0, "y") === 0 && dragDelta(9, -1, "y") === 1 && dragDelta(0, 6, "y") === -6);
  ok("knob drag: diagonal drags count the actual distance, direction only by left / right; pure up / down does not count", Math.abs(dragDelta(-3, 4) + 5) < 1e-9 && Math.abs(dragDelta(3, -4) - 5) < 1e-9 && dragDelta(0, 9) === 0 && dragDelta(1, 9) === 1 && dragDelta(-6, 0) === -6);
  ok("knob held at the screen edge: its own speed rises from 0.1 to 0.8, never faster", Math.abs(edgeRate(0) - 0.1) < 1e-9 && Math.abs(edgeRate(2000) - 0.8) < 1e-9 && edgeRate(9999) === edgeRate(2000) && edgeRate(600) > edgeRate(100));
  ok("knob drag: slow drags ×0.4, fast swipes ×1.5, monotonic in between, independent of direction", Math.abs(dragGain(0) - 0.4) < 1e-9 && Math.abs(dragGain(0.05) - 0.4) < 1e-9 && Math.abs(dragGain(2) - 1.5) < 1e-9 && dragGain(0.3) > dragGain(0.15) && dragGain(0.6) > dragGain(0.3) && dragGain(-0.6) === dragGain(0.6) && dragGain(NaN) === 0.4);
}

section("tags and covers");
{
  const enc = (s) => new TextEncoder().encode(s);
  const cat = (...parts) => { const n = parts.reduce((a, p) => a + p.length, 0), o = new Uint8Array(n); let i = 0; for (const p of parts) { o.set(p, i); i += p.length; } return o; };
  const u32 = (n) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
  const ss = (n) => new Uint8Array([(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127]);
  const jpeg = cat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), new Uint8Array(60).fill(7));
  const png = cat(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), new Uint8Array(60).fill(9));
  const utf16 = (s) => { const o = [0xff, 0xfe]; for (const ch of s) { const c = ch.charCodeAt(0); o.push(c & 255, c >> 8); } return new Uint8Array(o); };
  const frame3 = (id, body) => cat(enc(id), u32(body.length), new Uint8Array(2), body);
  const frame4 = (id, body) => cat(enc(id), ss(body.length), new Uint8Array(2), body);
  const tagOf = (ver, frames) => { const body = cat(...frames, new Uint8Array(32)); return cat(enc("ID3"), new Uint8Array([ver, 0, 0]), ss(body.length), body); };
  const audio = new Uint8Array(1000).fill(0x55);

  // ID3v2.3: UTF-16 title, latin1 artist, JPEG cover (UTF-16 description)
  let f = new File([tagOf(3, [
    frame3("TIT2", cat(new Uint8Array([1]), utf16("test2 标题"), new Uint8Array([0, 0]))),
    frame3("TPE1", cat(new Uint8Array([0]), enc("test1"))),
    frame3("APIC", cat(new Uint8Array([1]), enc("image/jpeg"), new Uint8Array([0, 3]), utf16("c"), new Uint8Array([0, 0]), jpeg)),
  ]), audio], "x.mp3");
  let m = await readMeta(f);
  ok("ID3v2.3: title (UTF-16), artist, JPEG cover", m.title === "test2 标题" && m.artist === "test1" && m.cover && m.cover.type === "image/jpeg" && m.cover.size === jpeg.length,
     `${m.title} / ${m.artist} / ${m.cover && m.cover.size}`);
  const coverBytes = new Uint8Array(await m.cover.arrayBuffer());
  ok("cover bytes taken out unchanged", coverBytes.every((b, i) => b === jpeg[i]));

  // ID3v2.4: UTF-8, PNG
  f = new File([tagOf(4, [frame4("TIT2", cat(new Uint8Array([3]), enc("Ünïcode 标题"))), frame4("TPE1", cat(new Uint8Array([3]), enc("艺人"))),
    frame4("APIC", cat(new Uint8Array([3]), enc("image/png"), new Uint8Array([0, 3]), enc("desc"), new Uint8Array([0]), png))]), audio], "y.mp3");
  m = await readMeta(f);
  ok("ID3v2.4: UTF-8, PNG cover", m.title === "Ünïcode 标题" && m.artist === "艺人" && m.cover && m.cover.type === "image/png");

  // ID3v2.2: three-letter frames
  const frame2 = (id, body) => cat(enc(id), new Uint8Array([(body.length >> 16) & 255, (body.length >> 8) & 255, body.length & 255]), body);
  f = new File([tagOf(2, [frame2("TT2", cat(new Uint8Array([0]), enc("Old"))), frame2("PIC", cat(new Uint8Array([0]), enc("JPG"), new Uint8Array([3]), new Uint8Array([0]), jpeg))]), audio], "z.mp3");
  m = await readMeta(f);
  ok("ID3v2.2: TT2, PIC", m.title === "Old" && m.cover && m.cover.type === "image/jpeg");

  // FLAC: Vorbis comments + PICTURE
  const le32 = (n) => new Uint8Array([n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255]);
  const vc = (...kv) => cat(le32(3), enc("abc"), le32(kv.length), ...kv.map((s) => cat(le32(enc(s).length), enc(s))));
  const block = (type, body, last = false) => cat(new Uint8Array([(last ? 0x80 : 0) | type, (body.length >> 16) & 255, (body.length >> 8) & 255, body.length & 255]), body);
  const pic = cat(u32(3), u32(10), enc("image/jpeg"), u32(0), u32(500), u32(500), u32(24), u32(0), u32(jpeg.length), jpeg);
  f = new File([enc("fLaC"), block(0, new Uint8Array(34)), block(4, vc("title=Flac Song", "ARTIST=FA")), block(6, pic, true), audio], "a.flac");
  m = await readMeta(f);
  ok("FLAC: title, artist, PICTURE cover", m.title === "Flac Song" && m.artist === "FA" && m.cover && m.cover.size === jpeg.length);

  // M4A: moov after mdat
  const box = (type, ...body) => { const b = cat(...body); return cat(u32(8 + b.length), typeof type === "string" ? enc(type) : type, b); };
  const A9 = (s) => cat(new Uint8Array([0xa9]), enc(s));
  const data = (kind, payload) => box("data", u32(kind), u32(0), payload);
  const ilst = box("ilst", box(A9("nam"), data(1, enc("M4A 标题"))), box(A9("ART"), data(1, enc("MA"))), box("covr", data(14, png)));
  const moov = box("moov", box("mvhd", new Uint8Array(20)), box("udta", box("meta", new Uint8Array(4), box("hdlr", new Uint8Array(25)), ilst)));
  f = new File([box("ftyp", enc("M4A "), new Uint8Array(4)), box("mdat", audio), moov], "b.m4a");
  m = await readMeta(f);
  ok("M4A: ©nam, ©ART, covr (moov at the end of the file)", m.title === "M4A 标题" && m.artist === "MA" && m.cover && m.cover.type === "image/png", `${m.title} / ${m.artist}`);

  // no tags: guess from the file name
  m = await readMeta(new File([audio], "test1 - test2 [abcdEFGH123].mp3"));
  ok("no tags: artist and title guessed from the file name (the id in square brackets at the end removed)", m.title === "test2" && m.artist === "test1" && m.cover === null);
  ok("double extension (xxx.mp3 [id].mp3): cleaned up fully", guessFromName("test1 - test2.mp3 [aB3dE5fG7hI].mp3").title === "test2");
  ok("title tag containing .mp3: removed", (await readMeta(new File([tagOf(3, [frame3("TIT2", cat(new Uint8Array([0]), enc("Song.mp3")))]), audio], "q.mp3"))).title === "Song");
  ok("file name without ' - ': all of it is the title", guessFromName("my_song.wav").title === "my song" && guessFromName("my_song.wav").artist === "");
  // broken tags: no exception
  m = await readMeta(new File([cat(enc("ID3"), new Uint8Array([3, 0, 0]), ss(5000), enc("TIT2"), u32(99999), audio)], "Broken.mp3"));
  ok("broken ID3: no error, falls back to the file name", m.title === "Broken");
}

section("BPM detection at a low sample rate (the player decodes to 22050 Hz for analysis)");
{
  // a synthetic four-four beat: kick on every beat, snare on 2 / 4, hats on every half beat
  function beatTrack(bpm, sr, seconds = 40) {
    const n = Math.round(sr * seconds), x = new Float32Array(n), beat = (60 / bpm) * sr;
    let seed = 1; const noise = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5);
    for (let k = 0; k * beat < n; k++) {
      const s = Math.round(k * beat);
      for (let i = 0; i < 0.12 * sr && s + i < n; i++) x[s + i] += 0.8 * Math.sin(2 * Math.PI * (55 + 60 * Math.exp(-i / (0.02 * sr))) * i / sr) * Math.exp(-i / (0.05 * sr));
      if (k % 2 === 1) for (let i = 0; i < 0.08 * sr && s + i < n; i++) x[s + i] += 0.4 * noise() * Math.exp(-i / (0.03 * sr));
      const h = Math.round(s + beat / 2);
      for (let i = 0; i < 0.02 * sr && h + i < n; i++) x[h + i] += 0.15 * noise() * Math.exp(-i / (0.005 * sr));
    }
    return x;
  }
  for (const [bpm, sr] of [[128, 22050], [90, 22050], [150, 24000], [174, 22050]]) {
    const x = beatTrack(bpm, sr);
    const g = detectBeatgrid([x, x], sr);
    ok(`${bpm} BPM @ ${sr} Hz`, g && (Math.abs(g.bpm - bpm) < 0.5 || (g.alternative && Math.abs(g.alternative - bpm) < 0.5) || Math.abs(g.bpm * 2 - bpm) < 0.5), g ? `measured ${g.bpm.toFixed(2)}${g.alternative ? ` / ${g.alternative}` : ""}` : "null");
  }
  const x = beatTrack(128, 22050);
  const a = measureLoudness([x, x], 22050).integrated;
  ok("loudness can be measured at 22050 Hz too (a sensible value)", Number.isFinite(a) && a < 0 && a > -40, `${a.toFixed(1)} LUFS`);
}

section("play modes, equaliser, balance, metronome, list filters");
{
  ok("play modes: four", PLAY_MODES.length === 4 && modeFlags("order").repeat === false && modeFlags("loop").repeat && modeFlags("one").one && modeFlags("shuffle").shuffle && modeFlags("shuffle").repeat);
  let s = sanitizeSettings({ eq: [3, 99, "x", -40], balance: 5, waveStyle: "zzz", sortBy: "nope", mode: "weird" });
  ok("settings: equaliser bands each clamped to ±12, missing ones filled with 0, other unknown values default", JSON.stringify(s.eq) === "[3,12,0,-12,0]" && s.balance === 1 && s.waveStyle === "auto" && s.sortBy === "default" && s.mode === "loop");
  ok("waveform style: not chosen = scrolling on small phones (SE 375×667, 4-inch 320×568, either orientation), flowing on bigger phones, tablets and computers", waveStyleOf(s, 375, 667) === "scroll" && waveStyleOf(s, 667, 375) === "scroll" && waveStyleOf(s, 320, 568) === "scroll" && waveStyleOf(s, 390, 844) === "flow" && waveStyleOf(s, 1024, 1366) === "flow" && waveStyleOf(s, 1440, 900) === "flow");
  ok("waveform style: a choice made in settings stays on every screen", waveStyleOf({ waveStyle: "flow" }, 375, 667) === "flow" && waveStyleOf({ waveStyle: "scroll" }, 1440, 900) === "scroll" && sanitizeSettings({ waveStyle: "flow" }).waveStyle === "flow");
  ok("settings: the default equaliser is never modified (a new array every time)", sanitizeSettings(null).eq !== DEFAULT_SETTINGS.eq);

  // a filter's gain (dB) at a frequency: computed directly from the transfer function
  const gainAt = (k, f, sr) => {
    const w = (2 * Math.PI * f) / sr, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
    const nr = k.b0 + k.b1 * c1 + k.b2 * c2, ni = -(k.b1 * s1 + k.b2 * s2), dr = 1 + k.a1 * c1 + k.a2 * c2, di = -(k.a1 * s1 + k.a2 * s2);
    return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
  };
  ok("equaliser: a peaking filter gives exactly the set gain at its centre frequency and 0 far away", near(gainAt(biquadCoeffs("peaking", 910, 6, 48000), 910, 48000), 6, 0.05) && Math.abs(gainAt(biquadCoeffs("peaking", 910, 6, 48000), 30, 48000)) < 0.3);
  ok("equaliser: a low shelf gives the set gain at low frequencies and 0 at high ones; a high shelf the reverse", near(gainAt(biquadCoeffs("lowshelf", 60, -9, 48000), 10, 48000), -9, 0.3) && Math.abs(gainAt(biquadCoeffs("lowshelf", 60, -9, 48000), 8000, 48000)) < 0.1
    && near(gainAt(biquadCoeffs("highshelf", 14000, 6, 48000), 22000, 48000), 6, 0.4) && Math.abs(gainAt(biquadCoeffs("highshelf", 14000, 6, 48000), 100, 48000)) < 0.1);
  ok("equaliser: a filter with gain 0 does not change the sound", (() => { const k = biquadCoeffs("peaking", 910, 0, 48000); return near(k.b0, 1) && near(k.b1, k.a1) && near(k.b2, k.a2); })());
  ok("equaliser: shelves at both ends, peaking in between; with any boost the whole is turned down a little first", eqType(0) === "lowshelf" && eqType(2) === "peaking" && eqType(EQ_FREQS.length - 1) === "highshelf" && near(eqPreamp([6, 0, -3, 0, 0]), -3.6) && eqPreamp([-6, 0, 0, 0, 0]) === 0);
  ok("balance: turning right lowers the left, the right stays", near(balanceGains(0.5).left, 0.5) && balanceGains(0.5).right === 1 && balanceGains(-1).right === 0 && balanceGains(0).left === 1);
  ok("soft limit: unchanged below 0.95, never above 1, symmetric", softLimit(0.5) === 0.5 && softLimit(-0.95) === -0.95 && softLimit(3) <= 1 && softLimit(3) > 0.99 && near(softLimit(-1.2), -softLimit(1.2)));
  const sine = (f, sr, n, a = 0.3) => Float32Array.from({ length: n }, (_, i) => a * Math.sin((2 * Math.PI * f * i) / sr));
  const rms = (x, from = 0) => Math.sqrt(x.subarray(from).reduce((s, v) => s + v * v, 0) / (x.length - from));
  let ch = [sine(910, 48000, 48000), sine(910, 48000, 48000)];
  applyOutputChain(ch, 48000, { eq: { on: true, gains: [0, 0, 6, 0, 0] }, balance: 0 });
  ok("offline output: the 910 Hz band raised 6 dB (with the −3.6 dB pre-attenuation, net +2.4 dB)", near(20 * Math.log10(rms(ch[0], 24000) / (0.3 / Math.SQRT2)), 6 - 3.6, 0.2), `${(20 * Math.log10(rms(ch[0], 24000) / (0.3 / Math.SQRT2))).toFixed(2)} dB`);
  ch = [sine(1000, 48000, 4800), sine(1000, 48000, 4800)];
  applyOutputChain(ch, 48000, { eq: { on: false, gains: [6, 6, 6, 6, 6] }, balance: -1 });
  ok("offline output: with the equaliser off the sound is unchanged; balance fully to one side silences the other channel", near(rms(ch[0]), 0.3 / Math.SQRT2, 1e-3) && rms(ch[1]) === 0);
  {
    // a 12 dB EQ boost + an already very full sound: the last stage is a look-ahead limiter (not clipping the excess flat): peaks ≤ 0.95, waveform undistorted
    const n = 48000, hot = [sine(910, 48000, n, 0.9), sine(910, 48000, n, 0.9)];
    applyOutputChain(hot, 48000, { eq: { on: true, gains: [0, 0, 12, 0, 0] }, balance: 0 });
    const peak = Math.max(...hot[0].subarray(4800).map(Math.abs));
    // waveform shape: once settled, almost perfectly correlated with a sine of the same frequency (clipping would lower it)
    let sxx = 0;
    for (let i = 24000; i < n; i++) sxx += hot[0][i] * hot[0][i];
    const ref = (k) => Math.sin((2 * Math.PI * 910 * k) / 48000);
    let best = 0; for (let ph = 0; ph < 53; ph++) { let a = 0, b = 0; for (let i = 24000; i < n; i += 3) { a += hot[0][i] * ref(i + ph); b += ref(i + ph) ** 2; } best = Math.max(best, a / Math.sqrt(b * sxx / 3)); }
    ok("offline output: a boosted equaliser does not clip either (look-ahead limiting, peak ≤ 0.95, still a sine)", peak <= 0.9501 && best > 0.999, `peak ${peak.toFixed(4)} corr ${best.toFixed(5)}`);
    const imp = [new Float32Array(4800), new Float32Array(4800)]; imp[0][1000] = 0.5; imp[1][4790] = 0.5;
    limitAligned(imp, 48000, OUT_LIMIT);
    ok("limiter (offline): the look-ahead delay is compensated, the last few milliseconds are there too", imp[0][1000] === 0.5 && imp[1][4790] === 0.5 && imp[0][999] === 0);
  }

  {
    // per-beat grid: a song speeding up gradually (a beat shrinking from 0.52 s to 0.48 s); the metronome should click on the table's beats, not on the straight grid
    const beats = []; let tt = 0.2; for (let k = 0; k < 200; k++) { beats.push(tt); tt += 0.52 - (0.04 * k) / 199; }
    const g = { bpm: 120, anchor: 0.2, beatsPerBar: 4, barOffset: 0, beats, mapBpm: 120 };
    const got = beatsBetween(g, 50, 60);
    const onMap = got.every((b) => beats.some((x) => Math.abs(x - b.time) < 1e-9));
    const k0 = beats.findIndex((x) => x >= 50), straight = 0.2 + k0 * 0.5;        // the same beat on the straight grid
    ok("metronome (per-beat grid): beats land exactly on the map, where a straight grid is already far off", onMap && near(got[0].time, beats[k0]) && Math.abs(straight - beats[k0]) > 0.1 && got[0].accent === (k0 % 4 === 0), `first beat ${got[0].time.toFixed(3)} vs straight ${straight.toFixed(3)}`);
    const ph = beatPhase(g, beats[120] + 0.25 * (beats[121] - beats[120]));
    ok("metronome (per-beat grid): progress through this beat is computed from the two beats around it in the map", ph.beat === 120 && near(ph.phase, 0.25));
    const dbl = beatsBetween({ ...g, bpm: 240 }, beats[100] - 1e-6, beats[101] + 1e-6), half = beatsBetween({ ...g, bpm: 60 }, beats[100] - 1e-6, beats[104] - 1e-6);
    ok("metronome (per-beat grid): synced at double, beats are added between two beats; at half, every other beat clicks", dbl.length === 3 && near(dbl[1].time, (beats[100] + beats[101]) / 2) && half.length === 2 && near(half[0].time, beats[100]) && near(half[1].time, beats[102]));
    const fb = firstBeatAt(g, beats[77] + 0.03);
    ok("metronome (per-beat grid): \"this is the first beat\" refers to the nearest beat in the map", near(fb.offset, 0.03) && fb.barOffset === 77 % 4);
  }
  {
    // can the per-beat grid be trusted: gradual drift is accepted; a sudden half-beat jump in the middle (lost track) is not
    const drift = [], slip = []; let a = 0.3, b = 0.3;
    for (let k = 0; k < 300; k++) { drift.push(a); a += 0.5 + 0.02 * Math.sin(k / 40); slip.push(b + (k >= 150 ? 0.25 : 0)); b += 0.5; }
    ok("per-beat grid: a map whose tempo drifts slowly is used, one that suddenly jumps half a beat (lost track) is not", mapIsSmooth(drift, 0.3, 120) && !mapIsSmooth(slip, 0.3, 120) && !mapIsSmooth(drift.slice(0, 20), 0.3, 120));
  }
  const grid = { bpm: 120, anchor: 0.1, beatsPerBar: 4, barOffset: 1 };
  let b = beatsBetween(grid, 0, 2.2);
  ok("metronome: a beat every half second from 0.1 s", b.length === 5 && near(b[0].time, 0.1) && near(b[4].time, 2.1));
  ok("metronome: the first beat of the bar is the barOffset beat, every 4 beats", b.map((x) => +x.accent).join("") === "01000" && beatsBetween(grid, 2.2, 3.2).map((x) => +x.accent).join("") === "10");
  ok("metronome: a manual offset shifts everything; ranges are half-open, so no beat clicks twice", near(beatsBetween(grid, 0, 1, 0.05)[0].time, 0.15) && beatsBetween(grid, 0.1, 0.6).length === 1 && beatsBetween(grid, 0.6, 1.1).length === 1);
  ok("metronome: no BPM, no beats", beatsBetween(null, 0, 5).length === 0 && beatsBetween({ bpm: 0 }, 0, 5).length === 0);
  ok("metronome: which beat this moment is in, and how far through", beatPhase(grid, 0.1).beat === 0 && near(beatPhase(grid, 0.35).phase, 0.5) && beatPhase(grid, 1.2).beat === 2 && beatPhase(null, 1) === null);
  let fb = firstBeatAt(grid, 1.13);            // nearest to 1.1 (beat 2): shift by +0.03 s, beat 2 becomes the first beat of the bar
  ok("metronome: resetting the first beat moves the nearest beat to this moment and makes it the first of the bar", near(fb.offset, 0.03) && fb.barOffset === 2 && beatsBetween({ ...grid, barOffset: fb.barOffset }, 1.1, 1.2, fb.offset)[0].accent === true && near(beatsBetween({ ...grid, barOffset: fb.barOffset }, 1.1, 1.2, fb.offset)[0].time, 1.13));
  fb = firstBeatAt(grid, 0.32);                // about equally far from 0.1 and 0.6, take the nearer (0.1, shift later by 0.22); the offset never exceeds half a beat
  ok("metronome: resetting the first beat shifts by at most half a beat", Math.abs(fb.offset) <= 0.25 + 1e-9 && firstBeatAt(null, 1) === null);
  ok("equaliser presets: flat, bass, vocal, treble, loud (no soft)", EQ_PRESETS.map((p) => p.id).join() === "flat,bass,vocal,treble,loud");

  const T = (id, title, artist, bpm, dir = "a", duration = 100, mtime = id) => ({ id, title, artist, bpm, dir, duration, path: `${dir}/${title}.mp3`, file: { lastModified: mtime } });
  const tracks = [T(0, "Beta", "Zed", 128), T(1, "alpha 10", "Amy", null, "b"), T(2, "Alpha 2", "amy", 174, "b", 50), T(3, "Gamma", "", 90, "a", 300, 0)];
  const ids = (o) => viewTracks(tracks, o).map((t) => t.id).join("");
  ok("list: the default is the original order", ids({}) === "0123");
  ok("list: search ignores case, needs every word, looks in title / artist / path", ids({ query: "ALPHA" }) === "12" && ids({ query: "alpha amy 2" }) === "2" && ids({ query: "b/" }) === "12" && ids({ query: "nothing" }) === "");
  ok("list: BPM range filter, songs without a measured BPM are dropped", ids({ bpmMin: 100 }) === "02" && ids({ bpmMax: 130 }) === "03" && ids({ bpmMin: 100, bpmMax: 130 }) === "0");
  ok("list: only the songs directly in one folder", ids({ dir: "b" }) === "12" && ids({ dir: "" }) === "" && ids({ dir: null }) === "0123");
  {
    const N = (id, dir) => ({ id, title: `t${id}`, dir, path: `${dir}/t${id}.mp3` });
    const nest = [N(0, "M"), N(1, "M/a"), N(2, "M/a/deep"), N(3, "M/b"), N(4, "M/a"), N(5, "M/10"), N(6, "M/2")];
    const nid = (o) => viewTracks(nest, o).map((t) => t.id).join("");
    ok("folders: songs directly inside / including subfolders", nid({ dir: "M" }) === "0" && nid({ dir: "M/a" }) === "14" && nid({ dir: "M/a", deep: true }) === "124" && nid({ dir: "M", deep: true }) === "0123456" && nid({ dir: "", deep: true }) === "0123456");
    ok("folders: a name that only shares a prefix is not inside", inFolder("M/ab", "M/a") === false && inFolder("M/a/x", "M/a") && inFolder("M/a", "M/a") && inFolder("x", ""));
    ok("folders: the common outermost folder", commonRoot(nest) === "M" && commonRoot([N(0, "M/a"), N(1, "M/a")]) === "M/a" && commonRoot([N(0, "x"), N(1, "y")]) === "" && commonRoot([]) === "" && commonRoot([N(0, "M/a"), N(1, "M/ab")]) === "M");
    const sub = subfolders(nest, "M");
    ok("folders: the subfolders one level down (numbers sorted by value, counts include deeper songs)", sub.map((f) => `${f.name}:${f.count}`).join() === "2:1,10:1,a:3,b:1" && sub[2].path === "M/a" && subfolders(nest, "M/a").map((f) => f.path).join() === "M/a/deep" && subfolders(nest, "M/b").length === 0);
    ok("folders: when the outermost level is empty (loose songs mixed with folders)", subfolders([N(0, ""), N(1, "x/y"), N(2, "z")], "").map((f) => f.path).join() === "x,z" && viewTracks([N(0, ""), N(1, "x")], { dir: "" }).length === 1);
    ok("folders: parent", parentDir("a/b/c") === "a/b" && parentDir("a") === "" && parentDir("") === "");
  }
  {
    const back = (c) => oklchToRgb(rgbToOklch(c));
    ok("background colour: OKLCH conversions round-trip without drift", [[255, 45, 85], [10, 132, 255], [30, 30, 30], [240, 240, 240], [52, 199, 89]].every((c) => back(c).every((v, i) => Math.abs(v - c[i]) <= 1)));
    const samples = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [255, 255, 255], [0, 0, 0], [90, 90, 90], [255, 0, 255], [20, 200, 220]];
    const Lof = (c) => rgbToOklch(c)[0], Cof = (c) => rgbToOklch(c)[1];
    ok("background colour: in light mode always light and pale (black text readable)", samples.every((c) => { const t = ambientTone(c, true); return Lof(t) >= AMBIENT_TONE.light.lo - 0.02 && Cof(t) <= AMBIENT_TONE.light.chroma + 0.01; }));
    ok("background colour: in dark mode always dark (white text readable), not glaring", samples.every((c) => { const t = ambientTone(c, false); return Lof(t) <= AMBIENT_TONE.dark.hi + 0.02 && Cof(t) <= AMBIENT_TONE.dark.chroma + 0.01; }));
    const hueGap = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
    ok("background colour: the hue is kept (a blue cover stays bluish)", hueGap(rgbToOklch(ambientTone([20, 60, 230], true))[2], rgbToOklch([20, 60, 230])[2]) < 0.12 && hueGap(rgbToOklch(ambientTone([230, 40, 40], false))[2], rgbToOklch([230, 40, 40])[2]) < 0.12);
    const px = new Uint8ClampedArray(4 * 4 * 4);
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) { const i = (y * 4 + x) * 4, c = y < 2 ? (x < 2 ? [255, 0, 0] : [0, 255, 0]) : (x < 2 ? [0, 0, 255] : [128, 128, 128]); px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; px[i + 3] = 255; }
    const cc = coverColors(px, 4);
    ok("background colour: one colour from each of the four corners, plus the whole image's average (vivid colours weigh more)", cc.length === 5 && cc[0][0] > 250 && cc[1][1] > 250 && cc[2][2] > 250 && Math.abs(cc[3][0] - 128) < 1 && cc[4][0] > cc[3][0] * 0.5 && Math.max(...cc[4]) - Math.min(...cc[4]) < 40);
  }
  ok("list: by title (numbers by value, ignoring case)", ids({ sortBy: "title" }) === "2103");
  ok("list: by BPM, songs without a value last; last when reversed too", ids({ sortBy: "bpm" }) === "3021" && ids({ sortBy: "bpm", desc: true }) === "2031");
  ok("list: by length, by modification time", ids({ sortBy: "duration" }) === "2013" && ids({ sortBy: "mtime", desc: true }) === "2103");
}

section("songs adjusted by hand: the beat grid is pinned (re-measuring does not overwrite it)");
{
  const song = { detectedBpm: 128, anchor: 0.42, beatsPerBar: 4, barOffset: 1, beats: [0.42, 0.89, 1.36, 1.83, 2.3, 2.77, 3.24, 3.71], halfShift: true, status: "done" };
  ok("only the meter changed (an absolute value): no pin needed", !needsPin({ ms: 0, bar: null, per: 3 }) && !needsPin(null));
  ok("offset or first beat changed (relative to the grid): pinned", needsPin({ ms: 12, bar: null, per: null }) && needsPin({ ms: 0, bar: 2, per: null }) && needsPin({ ms: 0, bar: 0, per: null }));
  ok("off-beat set (shifting half a beat on the detected grid, also relative): pinned; following detection (null) is not", needsPin({ ms: 0, bar: null, per: null, half: true }) && needsPin({ ms: 0, bar: null, per: null, half: false }) && !needsPin({ ms: 0, bar: null, per: 4, half: null }));
  ok("an offset under 0.5 ms counts as unchanged", !needsPin({ ms: 0.4, bar: null, per: null }));
  const pin = gridPin(song);
  ok("what is pinned is those grid fields, named like the library fields", Object.keys(pin).sort().join() === [...PIN_FIELDS].sort().join() && pin.detectedBpm === 128 && pin.anchor === 0.42 && pin.barOffset === 1 && pin.halfShift === true && pin.beats.length === 8);
  // re-measured: this song's fields in the library replaced entirely (a new version of detection moved the grid)
  Object.assign(song, { detectedBpm: 127.9, anchor: 0.18, barOffset: 3, beats: null, halfShift: false });
  ok("after re-measuring the pinned copy does not change (the beat map is a copy, not the same array)", pin.anchor === 0.42 && pin.detectedBpm === 128 && pin.barOffset === 1 && pin.beats.length === 8 && pin.halfShift === true);
  const back = sanitizePin(JSON.parse(JSON.stringify(pin)));
  ok("stored and read back identically", JSON.stringify(back) === JSON.stringify(pin));
  ok("pinned before analysis finished: the fields are empty (what the user heard then was the grid without detection results)", (() => { const p = gridPin({ status: "queued", detectedBpm: null, anchor: null, beatsPerBar: 4, barOffset: null, beats: null }); return p.detectedBpm === null && p.anchor === null && p.beatsPerBar === 4 && p.beats === null; })());
  ok("corrupt record: drop it entirely if it makes no sense, treat bad fields as empty", sanitizePin(null) === null && sanitizePin(5) === null && sanitizePin([1]) === null && (() => { const p = sanitizePin({ detectedBpm: "x", anchor: 1.5, beatsPerBar: 2.5, barOffset: "a", beats: [1, "b"], halfShift: 1 }); return p.detectedBpm === null && p.anchor === 1.5 && p.beatsPerBar === 4 && p.barOffset === null && p.beats === null && p.halfShift === true; })());
}

section("library file in the folder (in the app: analysis results and the user's settings travel with the folder)");
{
  const tk = (path, size, mtime = 1000) => ({ path, file: { size, lastModified: mtime } });
  ok("identifying songs: the relative path within the folder (without the outermost folder's name) + size", relKey("音乐/子/歌.mp3", 123) === "子/歌.mp3|123" && relKey("改了名的音乐/子/歌.mp3", 123) === "子/歌.mp3|123" && relKey("歌.mp3", 5) === "歌.mp3|5");
  ok("no such file: an empty library", JSON.stringify(parseLibrary(null)) === JSON.stringify(emptyLibrary()));
  ok("unknown formats (a future version, something else): neither read nor written", parseLibrary(JSON.stringify({ format: "x", songs: {} })) === null && parseLibrary(JSON.stringify({ format: "prostretch-library", version: 99, songs: {} })) === null);
  let threw = false; try { parseLibrary("{broken"); } catch { threw = true; }
  ok("broken content: parsing throws", threw);
  { const wr = []; const broken = await new FolderDb({ read: async () => "{\"format\":\"prostretch-li", write: async (x) => { wr.push(x); } }).open(); broken.attach([tk("M/a.mp3", 1)]); broken.putAnalysis(broken.keys.keys().next().value, { v: 1 }); await broken.flush();
    ok("the file was read but its content is broken (cut off while writing): treated as absent and rebuilt", broken.writable && wr.length === 1 && JSON.parse(wr[0]).songs["a.mp3|1"]); }

  // the folder moved, was renamed, or is on another device (modification times changed too): still matched by relative path + size
  const written = [];
  const old = { format: "prostretch-library", version: 1, songs: {
    "A/x.mp3|100": { m: 1, a: { v: 1, bpm: 128, status: "done" }, u: { bpm: 127.5, beat: { ms: 12, bar: 1, per: null }, pin: null, at: 50 } },
    "Old/y.mp3|200": { m: 1, a: { v: 1, bpm: 90, status: "done" } },
    "dup1/z.mp3|300": { a: { v: 1, bpm: 1, status: "done" } }, "dup2/z.mp3|300": { a: { v: 1, bpm: 2, status: "done" } },
  } };
  const db = await new FolderDb({ read: async () => JSON.stringify(old), write: async (t) => { written.push(t); } }).open();
  const x = tk("新名字/A/x.mp3", 100, 999), y = tk("新名字/New/y.mp3", 200), z = tk("新名字/z.mp3", 300), w = tk("新名字/w.mp3", 400);
  db.attach([x, y, z, w]);
  ok("after renaming or changing devices: relative path + size match (modification time ignored)", db.analysis(x)?.bpm === 128 && db.user(x)?.bpm === 127.5 && db.user(x)?.beat.ms === 12);
  ok("moved into another subfolder: found again by file name + size (only if unique), moved to the new key", db.analysis(y)?.bpm === 90 && db.data.songs["New/y.mp3|200"] && !db.data.songs["Old/y.mp3|200"]);
  ok("two matches by file name + size: no guessing", db.analysis(z) === null);
  ok("never stored: nothing", db.analysis(w) === null && db.user(w) === null);
  db.putAnalysis(w, { v: 1, bpm: 100, status: "done" });
  db.putUser(x, { bpm: null, beat: null, pin: null, at: 60 });
  await db.flush();
  const saved = JSON.parse(written.at(-1));
  ok("writing back: newly measured, changed and re-keyed entries are all there; the user's settings are kept even when cleared (with a time, so old ones on another device do not reappear)",
    saved.format === "prostretch-library" && saved.songs["w.mp3|400"].a.bpm === 100 && saved.songs["w.mp3|400"].m === 1000 && saved.songs["A/x.mp3|100"].u.at === 60 && saved.songs["A/x.mp3|100"].u.bpm === null && saved.songs["New/y.mp3|200"] && saved.songs["dup1/z.mp3|300"]);
  const n = written.length; await db.flush();
  ok("no changes, no write", written.length === n);

  const badWrites = [];
  const bad = await new FolderDb({ read: async () => { throw new Error("READ"); }, write: async (text) => { badWrites.push(text); } }).open();
  bad.attach([w]); bad.putAnalysis(w, { v: 1 }); await bad.flush();
  bad.putUser(w, { bpm: 120, beat: null, pin: null, at: 1 }); await bad.close();
  ok("the file is there but cannot be read (not downloaded from the cloud drive yet): no write this time, so what another device stored is not overwritten", bad.writable === false && badWrites.length === 0, `${badWrites.length} writes`);
  let err = null;
  const denied = await new FolderDb({ read: async () => null, write: async () => { const e = new Error("permission denied"); e.code = "DENIED"; throw e; }, onerror: (e, kind) => { err = kind + ":" + e.code; } }).open();
  denied.attach([w]); denied.putAnalysis(w, { v: 1 }); await denied.flush();
  ok("cannot write (Android granted read-only access): reported, and not retried this time", err === "write:DENIED" && denied.writable === false);
  const closing = []; const c = await new FolderDb({ read: async () => null, write: async (t) => { closing.push(t); } }).open();
  c.attach([w]); c.putUser(w, { bpm: 120, beat: null, pin: null, at: 1 }); await c.close(); c.putUser(w, { bpm: 130, beat: null, pin: null, at: 2 }); await c.flush();
  ok("changing folders: pending writes are written first, then no more writes", closing.length === 1 && JSON.parse(closing[0]).songs["w.mp3|400"].u.bpm === 120);
}

section("waveform: chunk by chunk (very long songs)");
{
  // a fake 100 s song: first half quiet, second half loud. Given all at once or in 7 pieces, the result is the same; half-way through only the first part has a waveform
  const sr = 8000, n = sr * 100, L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) L[i] = R[i] = (i < n / 2 ? 0.2 : 0.8) * Math.sin(i * 0.3);
  const whole = new PeakStream(100, 64).add(0, L, R, sr).peaks();
  const ps = new PeakStream(100, 64), cut = Math.round(n / 7 / 16) * 16;
  let half = null, halfReady = 0;
  for (let s = 0; s < n; s += cut) { ps.add(s / sr, L.subarray(s, Math.min(n, s + cut)), R.subarray(s, Math.min(n, s + cut)), sr); if (!half && ps.ready >= 0.4) { half = ps.peaks(); halfReady = ps.ready; } }
  const parts = ps.peaks();
  let diff = 0; for (let b = 0; b < 64; b++) diff = Math.max(diff, Math.abs(parts[b] - whole[b]));
  ok("given in chunks equals given all at once", diff < 0.02 && Math.abs(ps.ready - 1) < 1e-9, `difference ${diff.toFixed(4)}`);
  ok("given halfway: waveform at the front (scaled to the loudest so far, reaching 1), still empty behind", halfReady > 0.4 && halfReady < 0.6 && Math.abs(half[5] - 1) < 0.02 && half[63] === 0);
  ok("finished reading: the quiet half recomputed against the loudest of the whole song (lower)", Math.abs(parts[5] - Math.pow(0.25, 0.8)) < 0.03 && Math.abs(parts[60] - 1) < 0.02);
  const full = computePeaks([L, R], 64);
  let d2 = 0; for (let b = 0; b < 64; b++) d2 = Math.max(d2, Math.abs(parts[b] - full[b]));
  ok("matches the waveform computed from the whole song at once", d2 < 0.03, `difference ${d2.toFixed(4)}`);
}

section("library: a new batch of songs while analysis is halfway");
{
  // a fake analysis thread and fake decoding (Node has no Worker / OfflineAudioContext): only checks how the library queues work and notifies the UI
  const had = { W: globalThis.Worker, O: globalThis.OfflineAudioContext };
  globalThis.Worker = class { postMessage(m) { setTimeout(() => this.onmessage({ data: { id: m.id, result: { bpm: 120, anchor: 0, beatsPerBar: 4, lufs: -10, duration: 1 } } }), 60); } terminate() {} };
  globalThis.OfflineAudioContext = class { decodeAudioData() { return new Promise((r) => setTimeout(() => r({ numberOfChannels: 2, sampleRate: 22050, getChannelData: () => new Float32Array(2205) }), 20)); } };
  const { Library } = await import("../../player/library/library.js");
  const mk = (dir, name) => { const f = new File([new Uint8Array(64)], name, { lastModified: 1 }); Object.defineProperty(f, "webkitRelativePath", { value: `${dir}/${name}` }); return f; };
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const lib = new Library({ workers: 1 }), seen = [];
  lib.onchange = (t) => { if (t) seen.push(lib.tracks[t.id] === t); };
  await lib.setFiles([mk("A", "a1.mp3"), mk("A", "a2.mp3"), mk("A", "a3.mp3")]);
  const old = lib.tracks;
  await pause(30);                                          // the first song is decoding / being analysed
  await lib.setFiles([mk("B", "b1.mp3"), mk("B", "b2.mp3"), mk("B", "b3.mp3")]);
  await pause(700);
  ok("the song being analysed in the previous batch finishes as usual (its result goes into the cache)", old[0].status === "done");
  ok("but the UI is not told: the ids clash with the new songs, and telling it would write the old song's title and BPM onto that row of the new list", seen.length > 0 && seen.every(Boolean), `${seen.filter((x) => !x).length} / ${seen.length}`);
  ok("the new batch is all measured", lib.tracks.every((t) => t.status === "done" && t.bpm === 120));
  const lib2 = new Library({ workers: 1 });
  await lib2.setFiles([mk("A", "a1.mp3")]);
  await pause(30);
  await lib2.setFiles([mk("B", "b1.mp3")]);
  const fresh = lib2.tracks[0], got = await lib2.ensureAnalyzed(fresh, [new Float32Array(2205), new Float32Array(2205)], 22050);
  ok("a new song with the same id waits for its own analysis, not the old song's unfinished one", got === fresh && fresh.status === "done");
  await pause(200);
  globalThis.Worker = had.W; globalThis.OfflineAudioContext = had.O;
}

section("paged source (paged-source.js)");
{
  const n = 48000 * 3, L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = 0.7 * Math.sin(i * 0.01); R[i] = 0.3 * Math.sin(i * 0.013); }
  const ref = [L.slice(), R.slice()];
  const plain = new MemorySource([L.slice(), R.slice()], 48000, 4096);
  ok("it is a PagedSource, with the right kind, page count and length", plain instanceof PagedSource && plain.kind === "memory" && plain.pages === Math.ceil(n / 4096) && near(plain.duration, 3) && plain.hasPeaks === false);
  const pg = await plain.getPage(3), last = await plain.getPage(plain.pages - 1), out = await plain.readOut(1000, 5000), rd = await plain.read(0.5, 0.6);
  ok("one page = that stretch of the original", pg[0].length === 4096 && pg[0].every((v, i) => v === ref[0][3 * 4096 + i]) && pg[1].every((v, i) => v === ref[1][3 * 4096 + i]));
  ok("the last page is short", last[0].length === n - (plain.pages - 1) * 4096);
  ok("readOut takes any stretch; anything past the end is cut off", out[0].length === 5000 && out[1].length === 5000 && out[1].every((v, i) => v === ref[1][1000 + i]) && (await plain.readOut(n - 10, 100))[0].length === 10);
  ok("read takes seconds, at the sample rate given when opening", rd.sampleRate === 48000 && rd.channels[0].length === 4800 && rd.channels[0][0] === ref[0][24000]);
  const src = [L, R], packed = new MemorySource(src, 48000, 4096, true), pp = await packed.getPage(3);
  let err = 0; for (let i = 0; i < 4096; i++) err = Math.max(err, Math.abs(pp[0][i] - ref[0][3 * 4096 + i]), Math.abs(pp[1][i] - ref[1][3 * 4096 + i]));
  ok("packed to 16 bits: error within one quantisation step, the original floats returned at once", packed.packed && err < 0.7 / 32767 * 1.01 && L.length === 0, `error ${err.toExponential(2)}`);
  const mono = new MemorySource([ref[0].slice()], 48000, 4096), mp = await mono.getPage(0);
  ok("mono: both sides the same", mp[0].length === 4096 && mp[1].length === 4096 && mp[0].every((v, i) => v === mp[1][i] && v === ref[0][i]));
  plain.close(); packed.close(); mono.close();
  let threw = false; try { new PagedSource({ kind: "x", length: 1, sampleRate: 1, pageSize: 1 }).getPage(0); } catch { threw = true; }
  ok("the base class cannot fetch data itself (an unimplemented subclass throws rather than quietly returning nothing)", threw);
}

section("each song's own settings (song-prefs.js)");
{
  const store = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m }; };
  const T = (key, extra = {}) => ({ key, status: "done", detectedBpm: 120, anchor: 0.1, beatsPerBar: 4, barOffset: 0, halfShift: false, beats: null, tagBpm: null, ...extra });
  const st = store(), p = new SongPrefs({ storage: st }), a = T("a"), b = T("b");
  ok("never set: beats all empty, BPM uses the detected value", p.beat(a).ms === 0 && p.beat(a).bar === null && p.beat(a).half === null && !p.has(a) && !p.hasBpm(a));
  p.applyBpm(a, true);
  ok("applyBpm: unchanged → auto", a.bpm === 120 && a.bpmFrom === "auto" && a._auto === 120 && a._fixed === null);
  p.setBpm(a, 60.004); p.applyBpm(a, true);
  ok("manual changes take priority, stored with two decimals", a.bpm === 60 && a.bpmFrom === "manual" && p.hasBpm(a) && JSON.parse(st.m.get(PREF_KEYS.bpm)).a === 60);
  p.setBpm(a, 1000); ok("clamped to 30–300", p.bpm.a === 300);
  p.setBpm(a, 0); p.applyBpm(a, true);
  ok("setting 0 = removed, back to the detected value", !p.hasBpm(a) && a.bpm === 120 && a.bpmFrom === "auto");
  const tagged = T("t", { tagBpm: 128 });
  p.applyBpm(tagged, true); const withTag = tagged.bpm; p.applyBpm(tagged, false);
  ok("BPM written in the file: used only with the setting on", withTag === 128 && tagged.bpm === 120);
  // beats + pinned grid
  let r = p.setBeat(a, { per: 3 });
  ok("only the beats per bar changed: no grid pin needed", p.beat(a).per === 3 && !p.pinned(a) && r.released === false && p.has(a));
  r = p.setBeat(a, { ms: 25.4 });
  ok("offset changed: rounded, grid pinned; the pinned copy is the analysis result at that moment", p.beat(a).ms === 25 && p.beat(a).per === 3 && p.pinned(a) && p.ana(a) !== a && p.ana(a).detectedBpm === 120 && r.released === false);
  a.detectedBpm = 90;                                     // the library re-measured later
  ok("the pin is unchanged after re-measuring", p.ana(a).detectedBpm === 120);
  r = p.setBeat(a, { ms: 0 });
  ok("offset back to 0: released, back to the current analysis result (and the caller is told)", !p.pinned(a) && r.released === true && p.ana(a) === a);
  p.setBeat(a, { per: null });
  ok("all restored: no record for this song any more", !p.has(a) && st.m.get(PREF_KEYS.beat) === "{}");
  p.setBeat(b, { bar: 2, barBpm: 127.99996 });
  ok("the first beat is recorded together with the BPM at the time", p.beat(b).bar === 2 && p.beat(b).barBpm === 128);
  // loops
  p.setLoops(b, [{ a: 1, b: 2 }]);
  ok("storing / reading loops; when all are deleted the entry is gone", p.loopsOf(b).length === 1 && p.loopsOf(a).length === 0 && p.loopsOf(null).length === 0);
  p.setLoops(b, []); ok("empty = deleted", !("b" in p.loops));
  // reopened: read back from storage
  p.setBpm(b, 99); p.setLoops(b, [{ a: 3, b: 4 }]);
  const again = new SongPrefs({ storage: st });
  ok("read back after reopening", again.hasBpm(b) && again.beat(b).bar === 2 && again.loopsOf(b)[0].a === 3 && again.pinned(b) === p.pinned(b));
  // stored data corrupted
  const bad = store(); for (const k of Object.values(PREF_KEYS)) bad.setItem(k, "{not json");
  const pb = new SongPrefs({ storage: bad });
  ok("corrupt storage counts as empty and still works", !pb.has(a) && pb.beat(a).ms === 0 && pb.loopsOf(a).length === 0);
  ok("works without storage too", new SongPrefs({ storage: null }).beat(a).ms === 0);
  // syncing with the folder
  const db = { users: {}, user(t) { return this.users[t.key] || null; }, putUser(t, rec) { this.users[t.key] = rec; } };
  const s2 = store(), q = new SongPrefs({ storage: s2 }), x = T("x"), y = T("y"), z = T("z");
  q.setBpm(x, 100); q.touched(x);
  ok("without a folder, touched records the time and nothing else is needed", q.folderDb === null && q.at.x > 0);
  q.folderDb = db;
  db.users.y = { bpm: 77, beat: { ms: 12, bar: null, per: 6 }, pin: null, loops: [{ a: 5, b: 9 }], at: Date.now() + 1000 };      // a newer copy in the folder
  db.users.x = { bpm: 55, beat: null, pin: null, loops: null, at: 1 };                                                          // an older copy in the folder
  const changed = q.syncFolder([x, y, z]);
  ok("newer entries from the folder are read in", changed && q.bpm.y === 77 && q.beat(y).per === 6 && q.loopsOf(y)[0].b === 9);
  ok("newer local entries are written back to the folder", db.users.x.bpm === 100 && db.users.x.at === q.at.x);
  ok("entries in neither are left alone", !("z" in db.users) && !q.has(z));
  q.setLoops(z, [{ a: 1, b: 2 }]); q.touched(z);
  ok("with a folder, touched writes this song's whole record", db.users.z && db.users.z.loops.length === 1 && db.users.z.bpm === null);
}

section("where playback was left (session.js)");
{
  const m = new Map(), storage = { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
  let now = 1e12; const se = new PlaySession({ storage, now: () => now });
  const t1 = { path: "专辑/a.mp3", file: { size: 100 } }, t2 = { path: "专辑/b.mp3", file: { size: 200 } }, tracks = [t1, t2];
  ok("never recorded: nothing", se.last(tracks) === null && se.peek() === null);
  se.save(t2, 63.449, true);
  let l = se.last(tracks);
  ok("recorded: recognises the song, position to one decimal, was playing just now", l && l.track === t2 && l.pos === 63.4 && l.live === true);
  now += SESSION_LIVE + 1; l = se.last(tracks);
  ok("after 45 s: still recognised, but no longer counted as playing just now", l && l.track === t2 && l.live === false);
  se.save(t1, 5, false); now += 1000;
  ok("recorded while paused: not counted as playing", se.last(tracks).live === false && se.last(tracks).track === t1);
  ok("not in this batch of songs: nothing", se.last([t2]) === null);
  t1.unplayable = true; ok("that song cannot be played: nothing", se.last(tracks) === null); t1.unplayable = false;
  ok("same name but a different size: not recognised", se.last([{ path: "专辑/a.mp3", file: { size: 101 } }]) === null);
  now += SESSION_KEEP; ok("after 12 hours: nothing", se.last(tracks) === null);
  m.set("prostretch-session", "{bad"); ok("corrupt record: counts as nothing", se.last(tracks) === null && se.peek() === null);
  se.save(null, 1, true); ok("no song, nothing recorded", m.get("prostretch-session") === "{bad");
  const none = new PlaySession({ storage: null }); none.save(t1, 1, true);
  ok("no storage, no error", none.last(tracks) === null);
  // a second copy (Android app: after the UI is rebuilt the new page fetches it back from the app process)
  let kept = null; const mirror = { put: (j) => { kept = j; }, take: async () => kept };
  const m1 = new Map(), s1 = { getItem: (k) => (m1.has(k) ? m1.get(k) : null), setItem: (k, v) => m1.set(k, String(v)) };
  const a1 = new PlaySession({ storage: s1, now: () => now, mirror }); await a1.ready;
  a1.save(t2, 12.34, true);
  ok("a second copy is kept when recording", typeof kept === "string" && JSON.parse(kept).pos === 12.3);
  const m2 = new Map(), s2 = { getItem: (k) => (m2.has(k) ? m2.get(k) : null), setItem: (k, v) => m2.set(k, String(v)) };
  const a2 = new PlaySession({ storage: s2, now: () => now, mirror });
  ok("before it is fetched back: nothing yet", a2.peek() === null);
  await a2.ready; l = a2.last(tracks);
  ok("the new page fetched it back: recognises the song, the position and that it was playing just now", l && l.track === t2 && l.pos === 12.3 && l.live === true);
  m2.set("prostretch-session", JSON.stringify({ key: "专辑/a.mp3|100", pos: 7, playing: false, at: now }));
  const a3 = new PlaySession({ storage: s2, now: () => now, mirror }); await a3.ready;
  ok("this side has its own: not overwritten by the second copy", a3.last(tracks).track === t1);
  kept = "{bad"; const a4 = new PlaySession({ storage: { getItem: () => null, setItem: () => { throw new Error("should not store"); } }, now: () => now, mirror }); await a4.ready;
  ok("the second copy is corrupt: counts as nothing", a4.peek() === null);
  const a5 = new PlaySession({ storage: s1, mirror: { put: () => { throw new Error("x"); }, take: () => Promise.reject(new Error("no such method")) } }); await a5.ready; a5.save(t1, 1, true);
  ok("the shell lacks those two methods: works as usual", a5.last(tracks) && a5.last(tracks).track === t1);
}

section("library file: nothing in it is trusted");
{
  const { cleanAnalysis } = await import("../../player/library/folder-db.js");
  const good = { v: 3, sig: "s", status: "done", bpm: 128, anchor: 0.2, beatsPerBar: 4, barOffset: 1, halfShift: false, beats: [0.2, 0.67, 1.14], energy: 0.5, lufs: -9, duration: 200 };
  const c = cleanAnalysis({ ...good, extra: "<img onerror=x>", title: "x" });
  ok("a finished result comes back field by field, unknown fields dropped", c && c.bpm === 128 && c.beats.length === 3 && c.lufs === -9 && !("extra" in c) && !("title" in c));
  ok("not a result: null (no version, a list, a failure, an analysis under way)", [null, 5, [good], { ...good, v: "3" }, { ...good, status: "failed" }, { ...good, status: "analyzing" }, { ...good, status: undefined }].every((x) => cleanAnalysis(x) === null));
  ok("a tempo that is no tempo: the record is dropped", [0, -5, 1000, 1e9].every((bpm) => cleanAnalysis({ ...good, bpm }) === null));
  ok("text or markup where a number belongs: read as no value", (() => { const x = cleanAnalysis({ ...good, bpm: "<b>128</b>", anchor: "0.2", energy: {}, lufs: "loud", duration: -1, barOffset: 1e9, beatsPerBar: "four" }); return x && x.bpm === null && x.anchor === null && x.energy === null && !("lufs" in x) && !("duration" in x) && x.barOffset === null && x.beatsPerBar === 4; })());
  ok("a beat table that is not finite and strictly rising, or absurdly long: dropped, the rest kept", [[0.2, "0.67"], [0.2, 0.2], [1, 0.5], [0, Infinity], [0, NaN], Array.from({ length: 100001 }, (_, i) => i)].every((beats) => { const x = cleanAnalysis({ ...good, beats }); return x && x.beats === null && x.bpm === 128; }));
  ok("long texts are cut", cleanAnalysis({ ...good, sig: "x".repeat(5000), error: "y".repeat(5000) }).sig.length <= 200 && cleanAnalysis({ ...good, error: "y".repeat(5000) }).error.length <= 200);
}

section("tags: UTF-16 text in either byte order");
{
  const enc = (s) => new TextEncoder().encode(s), cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
  const u32 = (n) => new Uint8Array([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]), ss = (n) => new Uint8Array([(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127]);
  const utf16 = (s, big) => { const o = big ? [0xfe, 0xff] : [0xff, 0xfe]; for (const ch of s) { const c = ch.charCodeAt(0); big ? o.push(c >> 8, c & 255) : o.push(c & 255, c >> 8); } return new Uint8Array(o); };
  const frame = (id, body) => cat(enc(id), u32(body.length), new Uint8Array(2), body);
  const file = (big) => { const body = cat(frame("TIT2", cat(new Uint8Array([1]), utf16("标题 Title", big), new Uint8Array([0, 0]))), frame("TPE1", cat(new Uint8Array([1]), utf16("艺人", big))), new Uint8Array(32)); return new File([cat(enc("ID3"), new Uint8Array([3, 0, 0]), ss(body.length), body), new Uint8Array(500).fill(0x55)], "t.mp3"); };
  const le = await readMeta(file(false)), be = await readMeta(file(true));
  ok("little-endian byte-order mark", le.title === "标题 Title" && le.artist === "艺人", `${le.title} / ${le.artist}`);
  ok("big-endian byte-order mark (some taggers write it): the same text, not scrambled characters", be.title === "标题 Title" && be.artist === "艺人", `${be.title} / ${be.artist}`);
}

section("last session: forgotten when the queue has played to its end");
{
  const m = new Map(), storage = { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
  const puts = [], se = new PlaySession({ storage, now: () => 1e12, mirror: { put: (v) => puts.push(v), take: () => Promise.resolve(null) } }); await se.ready;
  const t = { path: "a.mp3", file: { size: 1 } };
  se.save(t, 12, true);
  ok("saved: there is something to continue", se.last([t]) && se.last([t]).track === t);
  se.clear();
  ok("cleared: nothing to continue, here and in the app's second copy", se.last([t]) === null && se.peek() === null && puts[puts.length - 1] === "");
  new PlaySession({ storage: null }).clear(); new PlaySession({ storage: { getItem: () => null, setItem() {}, removeItem() { throw new Error("x"); } }, mirror: { put() { throw new Error("y"); }, take: () => Promise.resolve(null) } }).clear();
  ok("no storage, or storage that throws: clearing does not throw", true);
}

section("native paged decoding: a long stretch is asked for in pieces");
{
  const { NativePcmSource } = await import("../../player/audio/native-pcm.js");
  const rate = 48000, length = rate * 400, value = (i) => ((i * 2654435761) >>> 0) / 4294967296 - 0.5;      // every sample a function of its position
  const asked = [], src = new NativePcmSource({ uri: "x" }, rate, 1 << 19, { id: "1", length, fileRate: rate });
  src._fetch = async (from, count, native) => { asked.push([from, count, native]); const n = Math.max(0, Math.min(count, length - from)), l = new Float32Array(n), r = new Float32Array(n); for (let i = 0; i < n; i++) { l[i] = value(from + i); r[i] = -l[i]; } return [l, r]; };
  const a = Math.round(3.5 * rate), whole = await src.read(3.5, 303.5), n = 300 * rate;
  let bad = 0; for (let i = 0; i < n; i += 997) if (whole.channels[0][i] !== Math.fround(value(a + i)) || whole.channels[1][i] !== -whole.channels[0][i]) bad++;
  for (const i of [0, (1 << 21) - 1, 1 << 21, (1 << 22) - 1, 1 << 22, n - 1]) if (whole.channels[0][i] !== Math.fround(value(a + i))) bad++;
  ok("300 s: several requests of at most 2^21 frames, at the file's own rate, back to back", asked.length === Math.ceil(n / (1 << 21)) && asked.every(([from, count, native], k) => native === true && count <= 1 << 21 && from === a + k * (1 << 21)), `${asked.length} requests`);
  ok("joined without a gap or a repeat: every sample is the one at its position", whole.channels[0].length === n && whole.channels[1].length === n && bad === 0 && whole.sampleRate === rate, `${bad} wrong`);
  asked.length = 0; const short = await src.read(1, 11);
  ok("a short stretch: one request", asked.length === 1 && short.channels[0].length === 10 * rate);
  asked.length = 0; const end = await src.read(350, 500);
  ok("past the end of the file: what there is, no padding", end.channels[0].length === 50 * rate && end.channels[1].length === 50 * rate, `${end.channels[0].length}`);
}

section("file names, the folder file's error text, the diagnostic log");
{
  const { guessFromName } = await import("../../player/library/tags.js");
  ok("a video id in square brackets at the end is stripped", guessFromName("Artist - Song [dQw4w9WgXcQ].mp3").title === "Song" && guessFromName("Song [a1B2c3D4e5F].m4a").title === "Song");
  ok("words in square brackets stay in the title", ["[Extended]", "[REMASTERED]", "[Bonus-Track]"].every((w) => guessFromName(`Artist - Song ${w}.flac`).title === `Song ${w}`), guessFromName("Artist - Song [Extended].flac").title);
  const { cleanAnalysis } = await import("../../player/library/folder-db.js");
  const noBeat = { v: 3, sig: "s", status: "done", bpm: null, error: "No beat detected" };
  ok("a note from the folder file: only the app's own wording is accepted", cleanAnalysis(noBeat).error === "No beat detected" && cleanAnalysis({ ...noBeat, error: "<img src=x onerror=alert(1)>" }).error === "" && cleanAnalysis({ ...noBeat, error: 5 }).error === "");
  const { note, readLog, clearLog } = await import("../../player/platform/diag.js");
  await clearLog();
  note("read failed content://com.android.externalstorage.documents/tree/My Songs/A Secret Title.mp3");
  note("open failed /Users/someone/Music/My Band/Private Song.flac: not found");
  note("The file “Private Song.mp3” couldn’t be opened");
  note("script error x is not a function @ app.js:12");
  const log = await readLog();
  ok("log lines: addresses, paths and quoted names are replaced; code messages are kept", !/Secret|Private|someone|My Band|My Songs/.test(log) && log.includes("content://…") && log.includes("x is not a function @ app.js:12"), log.replace(/\n/g, " | "));
  await clearLog();
}

section("page cache shared by the decoding sources; resampling in blocks");
{
  const src = new PagedSource({ kind: "x", length: 100, sampleRate: 1, pageSize: 10 });
  let loads = 0; const gates = [];
  const load = (i) => () => { loads++; return new Promise((res) => gates.push(() => res([new Float32Array([i]), new Float32Array([i])]))); };
  const a = src._cachedPage(1, load(1), 2), b = src._cachedPage(1, load(1), 2);
  ok("a page being fetched is fetched once however many ask", a === b && loads === 1);
  gates.shift()(); const p1 = await a;
  ok("then it comes from the cache", (await src._cachedPage(1, load(1), 2)) === p1 && loads === 1);
  const c = src._cachedPage(2, load(2), 2); gates.shift()(); await c;
  await src._cachedPage(1, load(1), 2);                                            // page 1 used again: page 2 is now the oldest
  const d = src._cachedPage(3, load(3), 2); gates.shift()(); await d;
  ok("only the most recently used pages are kept", src._cache.has(1) && src._cache.has(3) && !src._cache.has(2) && src._cache.size === 2);
  const late = src._cachedPage(4, load(4), 2); src._dropPages(); gates.shift()();
  ok("a page that arrives after the pages were dropped is handed over but not kept", (await late)[0][0] === 4 && src._cache.size === 0 && src._pending.size === 0);
  let threw = false; try { await src._cachedPage(5, () => Promise.reject(new Error("x")), 2); } catch { threw = true; }
  ok("a failed fetch is not remembered: the next request tries again", threw && !src._pending.has(5) && !src._cache.has(5));
  const { sincTable, resampleInto, TAPS } = await import("../../player/audio/chunked.js");
  const q = 44100 / 48000, table = sincTable(Math.min(1, 1 / q) * 0.94), n = 5000, half = TAPS / 2;
  const s0 = -half, len = Math.ceil(n * q) + TAPS + 2, L = new Float32Array(len), R = new Float32Array(len);
  for (let i = 0; i < len; i++) { L[i] = Math.sin((i + s0) * 0.05); R[i] = Math.cos((i + s0) * 0.031); }
  const whole = [new Float32Array(n), new Float32Array(n)], parts = [new Float32Array(n), new Float32Array(n)];
  resampleInto(whole, [L, R], s0, 0, 0, n, q, table);
  for (let at = 0; at < n; at += 777) resampleInto(parts, [L, R], s0, 0, at, Math.min(n, at + 777), q, table);
  let diff = 0, err = 0; for (let j = 0; j < n; j++) { if (whole[0][j] !== parts[0][j] || whole[1][j] !== parts[1][j]) diff++; if (j > 50 && j < n - 50) err = Math.max(err, Math.abs(whole[0][j] - Math.sin(j * q * 0.05))); }
  ok("resampling in blocks gives the same samples as in one go, and the sine comes out a sine", diff === 0 && err < 2e-3, `${diff} differ, error ${err.toExponential(1)}`);
}

section("each song's own settings: a reset here that is newer than the folder's copy");
{
  const m = new Map(), st = { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
  const db = { users: {}, user(t) { return this.users[t.key] || null; }, putUser(t, rec) { this.users[t.key] = rec; } };
  const q = new SongPrefs({ storage: st }), t = { key: "r", status: "done", detectedBpm: 120, anchor: 0, beatsPerBar: 4, barOffset: 0, halfShift: false, beats: null, tagBpm: null };
  q.setBpm(t, 90); q.touched(t); q.setBpm(t, 0); q.touched(t);                    // set, then reset: nothing left, but a time
  q.folderDb = db;
  db.users.r = { bpm: 90, beat: null, pin: null, loops: null, at: q.at.r - 5000 };
  q.syncFolder([t]);
  ok("the empty record replaces the folder's older settings, and they do not come back", db.users.r.bpm === null && db.users.r.at === q.at.r && !q.hasBpm(t));
}

section("export: the end of the song is not lost when it is made shorter");
{
  const { StemStream } = await import("../../player/stems/stem-stream.js");
  const sr = 48000, n = sr * 2, L = new Float32Array(n);
  for (let i = 0; i < n; i++) L[i] = (i >= n - 2400 ? 0.6 : 0.2) * Math.sin(i * (i >= n - 2400 ? 0.9 : 0.05));      // a louder, different tone in the last 50 ms
  const ending = (tempo, pitchSemitones) => {
    const st = new StemStream({ sampleRate: sr, tempo, pitchSemitones, formantSt: 0, formantEnabled: false, eq: null, comp: null, wasm: null, drop: 0 });
    const total = Math.round(n / tempo), half = n / 2, a = st.feed([L.slice(0, half), L.slice(0, half)], false)[0], b = st.feed([L.slice(half), L.slice(half)], true)[0];
    const out = new Float32Array(a.length + b.length); out.set(a); out.set(b, a.length);
    const last = Math.round(2400 / tempo); let e = 0; for (let i = total - last; i < Math.min(total, out.length); i++) e += out[i] * out[i];
    return { short: Math.max(0, total - out.length), rms: Math.sqrt(e / last) };
  };
  const fast = ending(4, 0), twice = ending(2, 0), low = ending(1, -12), plain = ending(1, 0);
  ok("×4, ×2 and an octave down: as many samples as the song should have, and its last 50 ms are in them", [fast, twice, low].every((r) => r.short === 0 && r.rms > 0.1), [fast, twice, low].map((r) => `short ${r.short}, level ${r.rms.toFixed(2)}`).join("; "));
  ok("unchanged speed: the ending at its own level", plain.short === 0 && plain.rms > 0.38, plain.rms.toFixed(2));
  // far too loud a song: the look-ahead limiter alone keeps the file under its ceiling (nothing clips after it; export ends as playback does)
  {
    const loud = Float32Array.from({ length: sr }, (_, i) => 2.4 * Math.sin(i * 0.05) * (i % 6000 < 300 ? 1.5 : 1));
    let peak = 0;
    for (const eq of [null, { on: true, gains: [6, 0, 0, 0, 6] }]) {
      const st = new StemStream({ sampleRate: sr, tempo: 1, pitchSemitones: 0, formantSt: 0, formantEnabled: false, eq, comp: null, wasm: null, drop: 0 });
      for (const part of [st.feed([loud.slice(0, sr / 2), loud.slice(0, sr / 2)], false), st.feed([loud.slice(sr / 2), loud.slice(sr / 2)], true)]) for (const c of part) for (const v of c) peak = Math.max(peak, Math.abs(v));
    }
    ok("a song 8 dB over full scale, with and without the equaliser: the exported peak stays at the limiters' 0.95", peak > 0.5 && peak <= OUT_LIMIT.threshold + 1e-4, peak.toFixed(4));
  }
}

section("surround files folded down to stereo");
{
  const { downmixGains, downmixStereo, stereoOf } = await import("../../player/core.js");
  const k = Math.SQRT1_2, sum = 1 + 2 * k, g = downmixGains(6);
  const shape = (side) => side.map(([c, x]) => `${c}:${x.toFixed(4)}`).join(" ");
  ok("5.1: L′ = L + 0.7071·C + 0.7071·Ls, R′ likewise with R and Rs, the LFE left out", shape(g.left) === `0:${(1 / sum).toFixed(4)} 2:${(k / sum).toFixed(4)} 4:${(k / sum).toFixed(4)}` && shape(g.right) === `1:${(1 / sum).toFixed(4)} 2:${(k / sum).toFixed(4)} 5:${(k / sum).toFixed(4)}`, shape(g.left));
  ok("the gains of each side add up to 1 for every layout (the result cannot peak above the loudest channel)", [3, 4, 5, 6, 8].every((n) => { const m = downmixGains(n); return [m.left, m.right].every((side) => near(side.reduce((a, [, x]) => a + x, 0), 1, 1e-12) && side.every(([c]) => c < n)); }));
  ok("3 = L R C, 4 = quad, 5 = 5.0, 8 = 7.1 (both surround pairs)", shape(downmixGains(3).right).startsWith("1:") && downmixGains(3).left[1][0] === 2 && downmixGains(4).left[1][0] === 2 && downmixGains(4).right[1][0] === 3
    && downmixGains(5).right.map(([c]) => c).join() === "1,2,4" && downmixGains(8).left.map(([c]) => c).join() === "0,2,4,6" && downmixGains(8).right.map(([c]) => c).join() === "1,2,5,7");
  ok("one, two, seven channels: no fold-down", [1, 2, 7, 9].every((n) => downmixGains(n) === null));
  // a 5.1 "song": every channel a different tone; the voice is only in the centre
  const n = 4800, tone = (f, a) => Float32Array.from({ length: n }, (_, i) => a * Math.sin(i * f));
  const src = [tone(0.01, 0.5), tone(0.013, 0.4), tone(0.05, 0.9), tone(0.002, 1), tone(0.021, 0.3), tone(0.027, 0.2)], copy = src.map((c) => c.slice());
  const out = downmixStereo(src);
  let err = 0, peak = 0; for (let i = 0; i < n; i++) {
    err = Math.max(err, Math.abs(out[0][i] - (copy[0][i] + k * copy[2][i] + k * copy[4][i]) / sum), Math.abs(out[1][i] - (copy[1][i] + k * copy[2][i] + k * copy[5][i]) / sum));
    peak = Math.max(peak, Math.abs(out[0][i]), Math.abs(out[1][i]));
  }
  ok("5.1 samples: the centre is in both sides, each surround in its own, written over the first two arrays (no copy)", out.length === 2 && out[0] === src[0] && out[1] === src[1] && err < 1e-6, `error ${err.toExponential(1)}`);
  ok("the fold-down peaks below the loudest channel that goes into it", peak <= 0.9 && peak > 0.3, peak.toFixed(3));
  const full = [0, 1, 2, 3, 4, 5].map(() => new Float32Array(16).fill(1)), fo = downmixStereo(full);
  ok("every channel at full scale together: exactly full scale, not above", near(fo[0][7], 1, 1e-6) && near(fo[1][7], 1, 1e-6) && fo[0][7] <= 1.0000001);
  const st = [tone(0.01, 0.5), tone(0.02, 0.5)], so = downmixStereo(st), mono = [tone(0.01, 0.5)], seven = [0, 1, 2, 3, 4, 5, 6].map((c) => new Float32Array(8).fill(c));
  ok("stereo and mono come back as they are; an unknown layout gives its first two channels untouched", so[0] === st[0] && so[1] === st[1] && so[0][100] === Math.fround(0.5 * Math.sin(1)) && downmixStereo(mono).length === 1 && downmixStereo(mono)[0] === mono[0]
    && downmixStereo(seven).length === 2 && downmixStereo(seven)[1][0] === 1);
  const data = [0, 1, 2, 3, 4, 5].map((c) => new Float32Array(8).fill(c === 2 ? 0.6 : 0)), buf = { numberOfChannels: 6, getChannelData: (c) => data[c] }, bo = stereoOf(buf, false);
  ok("a decoded buffer: its own first two blocks come back, with the centre in both", bo[0] === data[0] && bo[1] === data[1] && near(bo[0][0], 0.6 * k / sum, 1e-6) && near(bo[1][0], 0.6 * k / sum, 1e-6));
  // a 5.1 WAV read in pages gives the same as the fold-down of the whole file
  const { openFormat } = await import("../../player/audio/chunk-formats.js");
  const frames = 3000, ch = 6, wav = new Uint8Array(44 + frames * ch * 2), dv = new DataView(wav.buffer), put = (o, t) => { for (let i = 0; i < t.length; i++) wav[o + i] = t.charCodeAt(i); };
  put(0, "RIFF"); dv.setUint32(4, 36 + frames * ch * 2, true); put(8, "WAVEfmt "); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, ch, true); dv.setUint32(24, 48000, true);
  dv.setUint32(28, 48000 * ch * 2, true); dv.setUint16(32, ch * 2, true); dv.setUint16(34, 16, true); put(36, "data"); dv.setUint32(40, frames * ch * 2, true);
  const val = (i, c) => Math.round(20000 * Math.sin(i * 0.01 * (c + 1)));
  for (let i = 0; i < frames; i++) for (let c = 0; c < ch; c++) dv.setInt16(44 + (i * ch + c) * 2, val(i, c), true);
  const rdr = await openFormat(new File([wav], "s.wav"), null), got = await rdr.native(100, 1100), f = (v) => (v < 0 ? v / 32768 : v / 32767);
  let werr = 0; for (let i = 0; i < 1000; i++) werr = Math.max(werr, Math.abs(got[0][i] - (f(val(100 + i, 0)) + k * f(val(100 + i, 2)) + k * f(val(100 + i, 4))) / sum), Math.abs(got[1][i] - (f(val(100 + i, 1)) + k * f(val(100 + i, 2)) + k * f(val(100 + i, 5))) / sum));
  ok("a 5.1 WAV read in sections is folded down the same way", rdr.kind === "wav" && rdr.length === frames && werr < 1e-6, `error ${werr.toExponential(1)}`);
}

section("library: several listeners, option changes, files too large, storage that fails");
{
  const had = { W: globalThis.Worker, O: globalThis.OfflineAudioContext, I: globalThis.indexedDB };
  globalThis.Worker = class { postMessage(m) { setTimeout(() => this.onmessage({ data: { id: m.id, result: { bpm: 120, anchor: 0, beatsPerBar: 4, lufs: -10, duration: 1 } } }), 60); } terminate() {} };
  globalThis.OfflineAudioContext = class { decodeAudioData() { return new Promise((r) => setTimeout(() => r({ numberOfChannels: 2, sampleRate: 22050, getChannelData: () => new Float32Array(2205) }), 20)); } };
  const { Library, standaloneTracks } = await import("../../player/library/library.js");
  const mk = (name) => new File([new Uint8Array(64)], name, { lastModified: 1 });
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  // listeners
  const lib = new Library({ workers: 1 }), heard = { slot: 0, a: 0, b: 0 };
  lib.onchange = () => { heard.slot++; };
  const offA = lib.onChange(() => { heard.a++; throw new Error("a listener that fails"); }), errs = console.error; console.error = () => {};
  lib.onChange(() => { heard.b++; });
  await lib.setFiles([mk("one.mp3")]);
  const first = lib.tracks[0], waiting = lib.ensureAnalyzed(first);
  ok("the onchange slot and every onChange listener hear each change, also after one of them throws", heard.slot > 0 && heard.a === heard.slot && heard.b === heard.slot, JSON.stringify(heard));
  offA(); const before = { ...heard };
  // the options change while the song is being measured: that result is dropped and the song measured again; whoever waited gets the finished song
  await pause(30);
  lib.setOptions({ halfBeat: true });
  const got = await waiting;
  console.error = errs;
  ok("options changed mid-measurement: the one waiting gets the song once it is measured with the new options", got === first && first.status === "done" && first.sig === lib.sig && lib.sig === "ho" && first.bpm === 120);
  ok("a listener that was taken off hears nothing more; the others still do", heard.a === before.a && heard.b > before.b && heard.slot > before.slot);
  // files too large to decode whole
  const huge = (name) => ({ name, size: 200 << 20, lastModified: 1, slice: () => ({ arrayBuffer: () => Promise.reject(new Error("cannot read")) }), arrayBuffer: () => Promise.reject(new Error("must not be read whole")) });
  const lib2 = new Library({ workers: 1 });
  await lib2.setFiles([huge("mix.webm"), huge("set.wav")]);
  await Promise.all(lib2.tracks.map((t) => lib2.ensureAnalyzed(t)));
  ok("over 150 MB in a format that cannot be read in sections: \"too large\", without trying", lib2.tracks[0].status === "failed" && lib2.tracks[0].error === "File too large to analyze");
  ok("over 150 MB in a format that can, but this file will not open in sections: \"too large\" as well, not decoded whole", lib2.tracks[1].status === "failed" && lib2.tracks[1].error === "File too large to analyze", lib2.tracks[1].error);
  const { openChunked } = await import("../../player/audio/chunked.js");
  const unreadable = (name) => ({ name, size: 50 << 20, slice: () => ({ arrayBuffer: () => Promise.reject(new Error("cannot read")) }) });
  ok("openChunked: a file whose reader fails to open gives null (the caller decodes it whole), for MP3 and the other formats", (await openChunked(unreadable("a.mp3"), 48000)) === null && (await openChunked(unreadable("a.flac"), 48000)) === null && (await openChunked(unreadable("a.m4a"), 48000)) === null);
  // songs opened only to be processed: tags read three at a time, the result in the order given
  let active = 0, most = 0;
  const slow = (name, ms) => ({ name, size: 64, lastModified: 1, slice: () => ({ arrayBuffer: async () => { most = Math.max(most, ++active); await pause(ms); active--; return new ArrayBuffer(16); } }) });
  const names = ["A - one.mp3", "B - two.flac", "notes.txt", "C - three.m4a", "._D - hidden.mp3", "E - four.wav", "F - five.ogg", "G - six.mp3", "H - seven.mp3"], delays = [50, 5, 0, 30, 0, 1, 40, 2, 20];
  const alone = await standaloneTracks(names.map((nm, i) => slow(nm, delays[i])));
  ok("standaloneTracks: audio files only, in the order given however long each takes, three being read at a time", alone.map((t) => t.title).join() === "one,two,three,four,five,six,seven" && alone.map((t) => t.artist).join("") === "ABCEFGH" && alone.every((t) => t.meta && t.id === -1) && most === 3, `${alone.map((t) => t.title).join()} · ${most} at a time`);
  // storage whose transactions abort (full, or private browsing): nothing waits for ever, and the library works without a cache
  const request = () => ({ result: undefined });
  globalThis.indexedDB = { open() { const req = {}; setTimeout(() => { req.result = { close() {}, createObjectStore() {}, transaction() { const tx = { error: new Error("QuotaExceededError"), objectStore: () => ({ get: request, put: request, clear: request }) }; setTimeout(() => tx.onabort(), 5); return tx; } }; req.onsuccess(); }, 5); return req; } };
  const fresh = await import("../../player/library/library.js?storage-aborts");            // a second copy of the module: the first one has already found no storage
  const timeout = (p, ms) => Promise.race([p.then((v) => ({ v })), pause(ms).then(() => "hung")]);
  const cleared = await timeout(fresh.cacheClear(), 1000);
  ok("a transaction that aborts: the cache helper comes back (with nothing) instead of waiting for ever", cleared !== "hung" && cleared.v === undefined);
  const lib3 = new fresh.Library({ workers: 1 });
  const loaded = await timeout(lib3.setFiles([mk("x.mp3")]), 1000), done = loaded === "hung" ? "hung" : await timeout(lib3.ensureAnalyzed(lib3.tracks[0]), 2000);
  ok("the library reads and measures songs all the same", loaded !== "hung" && done !== "hung" && lib3.tracks[0].status === "done" && lib3.tracks[0].bpm === 120);
  // the remembered folder: its record cannot be read → "none remembered"; one entry that cannot be read is left out of the walk
  const { reopenLastDirectory } = await import("../../player/library/sources.js");
  let said = ""; try { await reopenLastDirectory(); } catch (e) { said = e.message; }
  ok("the remembered folder's record cannot be read: treated as none remembered", said === "No remembered folder");
  const fileH = (name, bad = false) => [name, { kind: "file", getFile: () => (bad ? Promise.reject(new Error("locked")) : Promise.resolve(new File([new Uint8Array(4)], name))) }];
  const dirH = (name, list, bad = false) => ({ kind: "directory", name, queryPermission: async () => "granted", async *entries() { if (bad) throw new Error("gone"); yield* list; } });
  const root = dirH("Music", [fileH("a.mp3"), fileH("locked.mp3", true), fileH(".hidden.mp3"), ["Sub", dirH("Sub", [fileH("b.flac")])], ["Gone", dirH("Gone", [], true)], fileH("c.wav")]);
  globalThis.indexedDB = { open() { const req = {}; setTimeout(() => { req.result = { close() {}, transaction() { const r = { result: root }, tx = { objectStore: () => ({ get: () => r }) }; setTimeout(() => tx.oncomplete(), 5); return tx; } }; req.onsuccess(); }, 5); return req; } };
  const walked = await reopenLastDirectory();
  ok("walking a folder: an unreadable file and an unreadable subfolder are left out, the rest comes with its path", walked.map((f) => f.webkitRelativePath).join() === "Music/a.mp3,Music/Sub/b.flac,Music/c.wav", walked.map((f) => f.webkitRelativePath).join());
  await pause(200);
  globalThis.Worker = had.W; globalThis.OfflineAudioContext = had.O; globalThis.indexedDB = had.I;
}

section("reading the folder again: what changed, and which songs are new");
{
  const had = { W: globalThis.Worker, O: globalThis.OfflineAudioContext };
  globalThis.Worker = class { postMessage(m) { setTimeout(() => this.onmessage({ data: { id: m.id, result: { bpm: 120, anchor: 0, beatsPerBar: 4, lufs: -10, duration: 1 } } }), 5); } terminate() {} };
  globalThis.OfflineAudioContext = class { decodeAudioData() { return new Promise((r) => setTimeout(() => r({ numberOfChannels: 2, sampleRate: 22050, getChannelData: () => new Float32Array(2205) }), 2)); } };
  const { Library } = await import("../../player/library/library.js");
  const { NewSongs } = await import("../../player/library/new-songs.js");
  const mk = (path, size = 64, at = 1) => { const f = new File([new Uint8Array(size)], path.split("/").pop(), { lastModified: at }); Object.defineProperty(f, "webkitRelativePath", { value: path }); return f; };
  const data = new Map(), store = { get: async (k) => structuredClone(data.get(k)), put: async (k, v) => { data.set(k, structuredClone(v)); } };
  const open = async (files) => { const lib = new Library({ workers: 1 }); lib.newSongs = new NewSongs({ store }); const found = await lib.setFiles(files); return { lib, found }; };
  const fresh = (lib) => lib.tracks.filter((t) => t.fresh).map((t) => t.title).join(), names = (lib) => lib.tracks.map((t) => t.title).join();
  const one = await open([mk("M/a.mp3"), mk("M/c.mp3")]), lib = one.lib, told = [];
  ok("a folder opened for the first time: nothing is new", one.found === 0 && fresh(lib) === "");
  const [a, c] = lib.tracks;
  lib.onchange = (t, d) => { if (!t) told.push(d); };
  ok("read again unchanged: nothing happens and no one is told", (await lib.refresh([mk("M/a.mp3"), mk("M/c.mp3"), mk("M/cover.jpg")])) === null && told.length === 0);
  let ready = "";
  const d = await lib.refresh([mk("M/a.mp3"), mk("M/b.mp3"), mk("M/c.mp3")], { prepare: (x) => { ready = x.map((t) => `${t.title}${t.id}${told.length}`).join(); } });
  ok("a song was added: in its place, marked as new; the others are the same objects with ids that follow", names(lib) === "a,b,c" && lib.tracks[0] === a && lib.tracks[2] === c && c.id === 2 && fresh(lib) === "b" && d.found === 1 && told[0] === d && ready === "b10");
  await Promise.all(lib.tracks.map((t) => lib.ensureAnalyzed(t)));
  ok("the added song is analysed like the others", lib.tracks.every((t) => t.status === "done"));
  await lib.refresh([mk("M/a.mp3", 80, 2), mk("M/c.mp3", 90, 2)], { keep: (t) => t === c });
  ok("a song gone leaves; an edited file is read afresh and is not new; the song playing stays as it is", names(lib) === "a,c" && lib.tracks[0] !== a && lib.tracks[0].file.size === 80 && lib.tracks[1] === c && fresh(lib) === "");
  await lib.refresh([mk("M/a.mp3", 80, 2)], { partial: true });
  ok("read only in part: a missing song stays", names(lib) === "a,c");
  ok("no songs at all: the list stays", (await lib.refresh([mk("M/x.txt")])) === null && names(lib) === "a,c");
  // across sessions
  const two = await open([mk("M/a.mp3", 80, 2), mk("M/b.mp3"), mk("M/n.mp3"), mk("M/o.mp3")]);
  ok("opened again later: songs added meanwhile are new; one not played yet still is, though not counted again", two.found === 2 && fresh(two.lib) === "b,n,o", `${two.found} ${fresh(two.lib)}`);
  const n = two.lib.tracks.find((t) => t.title === "n");
  ok("played: not new any more, and only the first time counts", two.lib.newSongs.played(n) && !n.fresh && !two.lib.newSongs.played(n));
  const three = await open([mk("M/a.mp3", 80, 2), mk("M/sub/b.mp3"), mk("M/n.mp3"), mk("M/o.mp3")]);
  ok("that is remembered; a song moved to a subfolder does not count as found", three.found === 0 && !/n/.test(fresh(three.lib)) && /o/.test(fresh(three.lib)), fresh(three.lib));
  const other = await open([mk("M/x.mp3"), mk("M/y.mp3")]);
  ok("another folder with the same name: nothing in it is new", other.found === 0 && fresh(other.lib) === "");
  const loose = await open([mk("p.mp3"), mk("q.mp3")]);
  ok("songs opened one by one are not tracked", loose.found === 0 && data.size === 1);
  // a song moved to a subfolder while it plays: what the folder's library file holds about it goes on with the moved one
  const { FolderDb } = await import("../../player/library/folder-db.js");
  const moved = await open([mk("K/a.mp3"), mk("K/b.mp3")]);
  let text = JSON.stringify({ format: "prostretch-library", version: 1, songs: { "a.mp3|64": { u: { bpm: 133, at: 5 } } } });
  const kdb = moved.lib.folderDb = await new FolderDb({ read: async () => text, write: async (s) => { text = s; } }).open();
  kdb.attach(moved.lib.tracks);
  const playingNow = moved.lib.tracks[0];
  await moved.lib.refresh([mk("K/sub/a.mp3"), mk("K/b.mp3")], { keep: (t) => t === playingNow });
  const there = moved.lib.tracks.find((t) => t.path === "K/sub/a.mp3");
  ok("moved while it plays: its saved settings go with it", moved.lib.tracks.includes(playingNow) && (kdb.user(there) || {}).bpm === 133 && !kdb.user(playingNow));
  await kdb.close();
  // the picked folder in a browser
  const { reopenLastDirectory } = await import("../../player/library/sources.js"), I = globalThis.indexedDB;
  let list = ["a.mp3"], bad = "", grant = "granted", lost = "", away = false;
  const missing = () => Object.assign(new Error("gone"), { name: "NotFoundError" });
  const root = { kind: "directory", name: "Music", queryPermission: async () => grant, async *entries() { if (away && lost !== "walking") throw missing(); for (const nm of list) yield [nm, { kind: "file", getFile: async () => { if (nm === lost) throw missing(); if (away) { lost = ""; throw missing(); } if (nm === bad) throw new Error("locked"); return new File([new Uint8Array(4)], nm); } }]; } };
  globalThis.indexedDB = { open() { const req = {}; setTimeout(() => { req.result = { close() {}, transaction() { const r = { result: root }, tx = { objectStore: () => ({ get: () => r }) }; setTimeout(() => tx.oncomplete(), 2); return tx; } }; req.onsuccess(); }, 2); return req; } };
  const files = await reopenLastDirectory(); list = ["a.mp3", "b.mp3"];
  const again = await files.rescan(); bad = "b.mp3"; const part = await files.rescan(); bad = "";
  lost = "b.mp3"; const deleted = await files.rescan(); lost = "walking"; away = true; const drive = await files.rescan().then(() => "read", (e) => e.name); lost = ""; away = false; grant = "prompt"; const denied = await files.rescan();
  globalThis.indexedDB = I;
  ok("a folder picked in the browser can be read again; an unreadable file makes the reading partial; without permission it is null", again.length === 2 && !again.partial && part.length === 1 && part.partial === true && denied === null);
  ok("a file deleted meanwhile is simply not there; a drive that goes away during the reading fails it, so no song leaves the list", deleted.length === 1 && !deleted.partial && drive === "NotFoundError", drive);
  await new Promise((r) => setTimeout(r, 100));
  globalThis.Worker = had.W; globalThis.OfflineAudioContext = had.O;
}

section("seeking in compressed files: a stretch without cut points");
{
  const { makeSeeker } = await import("../../player/audio/chunk-formats.js");
  // a 60 MB stream with a cut point every 9 KB or so (4096 samples each), except in a dead zone where none is recognised (damaged data)
  // (the zones go up to 15 MB: below a target the search steps down one window at a time, 48 times at most, so about 18 MB is as far as it gets)
  const stream = (dead, seed) => {
    let s = seed; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
    const pts = []; let off = 1000, pos = 0;
    while (off < 60e6) { if (!(dead && off >= dead[0] && off < dead[1])) pts.push({ pos, off }); off += Math.round(9000 * (0.5 + rnd())); pos += 4096; }
    const st = { pts, total: pos, reads: 0, scan: async (o, n) => { st.reads++; return pts.filter((p) => p.off >= o && p.off < o + n + 32).map((p) => ({ ...p })); } };
    return st;
  };
  const WIN = 384 << 10; let threw = 0, after = 0, unreal = 0, far = 0, n = 0, reads = 0;
  for (const dead of [null, [20e6, 22e6], [5e6, 20e6], [59e6, 60e6]]) for (const seed of [1, 2]) {
    const st = stream(dead, seed), seeker = makeSeeker({ start: 1000, end: 60e6, total: st.total, scan: st.scan });
    let s = 99 + seed; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
    for (let q = 0; q < 150; q++) {
      const target = Math.floor(rnd() * st.total); n++;
      let got = null; try { got = await seeker.before(target); } catch { threw++; continue; }
      if (got.pos > target) after++;
      if (!st.pts.some((p) => p.pos === got.pos && p.off === got.off)) unreal++;
      let truth = st.pts[0]; for (const p of st.pts) { if (p.pos <= target) truth = p; else break; }
      if (truth.off - got.off > WIN + 20000) far++;                                // further back than one window: decoding from there would read far too much
    }
    reads += st.reads;
  }
  ok("with or without a dead zone: every seek ends, at a real cut point at or before the target", threw === 0 && after === 0 && unreal === 0, `${n} seeks: ${threw} failed, ${after} past the target, ${unreal} not a cut point`);
  ok("and within one window of the nearest one, in a few reads each", far === 0 && reads / n < 12, `${far} too far back, ${(reads / n).toFixed(1)} reads per seek`);
}

section("WAV writing (wav.js)");
{
  const { wavHeader, pcm24, WAV_MAX_BYTES } = await import("../../player/audio/wav.js");
  const h = new DataView(wavHeader(2, 1000, 48000)), txt = (o) => String.fromCharCode(h.getUint8(o), h.getUint8(o + 1), h.getUint8(o + 2), h.getUint8(o + 3));
  ok("24-bit header: 44 bytes, sizes, rate, block size", h.byteLength === 44 && txt(0) === "RIFF" && txt(8) === "WAVE" && txt(12) === "fmt " && txt(36) === "data" && h.getUint32(4, true) === 36 + 6000 && h.getUint32(40, true) === 6000
    && h.getUint16(20, true) === 1 && h.getUint16(22, true) === 2 && h.getUint32(24, true) === 48000 && h.getUint32(28, true) === 288000 && h.getUint16(32, true) === 6 && h.getUint16(34, true) === 24);
  const h8 = new DataView(wavHeader(1, 500, 2000, 8));
  ok("8-bit mono header (the silent track of the system media controls)", h8.getUint32(4, true) === 536 && h8.getUint32(40, true) === 500 && h8.getUint32(28, true) === 2000 && h8.getUint16(32, true) === 1 && h8.getUint16(34, true) === 8);
  let threw = false; try { wavHeader(2, Math.floor(WAV_MAX_BYTES / 6) + 1, 48000); } catch (e) { threw = e instanceof RangeError; }
  ok("more than a WAV can hold: an error, not a wrong length", threw && wavHeader(2, Math.floor(WAV_MAX_BYTES / 6), 48000).byteLength === 44);
  const b = pcm24([new Float32Array([0, 1, -1, 2]), new Float32Array([0.5, -0.5, 0, -2])]);
  ok("24-bit packing: interleaved, little-endian, clamped at full scale", b.length === 24 && [...b.slice(0, 6)].join() === "0,0,0,0,0,64" && [...b.slice(6, 12)].join() === "255,255,127,1,0,192" && [...b.slice(12, 15)].join() === "1,0,128" && [...b.slice(18, 24)].join() === "255,255,127,1,0,128", [...b].join(" "));
}

console.log(fail ? `\nsome failed  (${pass} passed, ${fail} failed)\n  ${failures.join("\n  ")}` : `\nall passed  (${pass} passed, 0 failed)`);
if (fail) process.exitCode = 1;
