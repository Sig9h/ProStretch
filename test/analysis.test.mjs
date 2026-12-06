// analysis.test.mjs — the parts of analysis/ that can be checked without a song: loudness against what ITU-R BS.1770 says of signals that can be synthesised,
// the BeatGrid conversions, and two rules of the beat detector's double-tempo step, on synthesised drum patterns.
//   node test/analysis.test.mjs
import { measureLoudness, kWeighting } from "../analysis/loudness.js";
import { BeatGrid, wrapHalf } from "../analysis/beatgrid.js";
import { detectBeatgrid, onsetEnvelope } from "../analysis/beat-detect.js";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${name}${detail ? "  " + detail : ""}`);
  cond ? pass++ : fail++;
};
const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance;
const throws = (fn) => { try { fn(); } catch { return true; } return false; };

// ---------------------------------------------------------------- loudness
console.log("===== loudness.js (ITU-R BS.1770) =====");
{
  const sine = (sampleRate, seconds, dbfs, hz = 1000) => { const x = new Float32Array(Math.round(sampleRate * seconds)), a = Math.pow(10, dbfs / 20); for (let i = 0; i < x.length; i++) x[i] = a * Math.sin((2 * Math.PI * hz * i) / sampleRate); return x; };
  // the K-weighting at 48 kHz is the pair of filters printed in BS.1770 (a0 = 1)
  const [shelf, highpass] = kWeighting(48000);
  const printed = [[1.53512485958697, -2.69169618940638, 1.19839281085285, -1.69065929318241, 0.73248077421585], [1, -2, 1, -1.99004745483398, 0.99007225036621]];
  const worst = Math.max(...shelf.map((v, i) => Math.abs(v - printed[0][i])), ...highpass.map((v, i) => Math.abs(v - printed[1][i])));
  ok("48 kHz K-weighting coefficients are the ones printed in BS.1770", worst < 1e-6, `largest difference ${worst.toExponential(1)}`);

  for (const sampleRate of [48000, 44100, 22050]) {
    // the calibration signal of BS.1770 / EBU Tech 3341: a 1 kHz sine at −23 dBFS in both channels reads −23.0 LUFS
    const x = sine(sampleRate, 20, -23), stereo = measureLoudness([x, x], sampleRate);
    ok(`${sampleRate} Hz: 1 kHz stereo sine at −23 dBFS reads −23.0 LUFS`, near(stereo.integrated, -23, 0.1), `${stereo.integrated.toFixed(3)} LUFS`);
    ok(`${sampleRate} Hz: the sample peak is the sine's amplitude`, near(20 * Math.log10(stereo.peak), -23, 0.01), `${(20 * Math.log10(stereo.peak)).toFixed(3)} dBFS`);
    // one channel passed = one channel counted (BS.1770 sums the channels' powers): half the power of the stereo pair, 3.01 LU lower
    const mono = measureLoudness([x], sampleRate).integrated;
    ok(`${sampleRate} Hz: one channel alone reads 3.01 LU lower`, near(mono, stereo.integrated - 3.0103, 0.01), `${mono.toFixed(3)} LUFS`);
    // level changes go straight through
    const louder = measureLoudness([sine(sampleRate, 20, -13), sine(sampleRate, 20, -13)], sampleRate).integrated;
    ok(`${sampleRate} Hz: 10 dB more level reads 10 LU more`, near(louder, stereo.integrated + 10, 0.01), `${louder.toFixed(3)} LUFS`);
    // gating: digital silence falls under the absolute gate (−70 LUFS), a stretch 20 dB down under the relative gate (10 LU below the rest)
    const withSilence = new Float32Array(x.length * 2); withSilence.set(x, x.length / 2);
    const gatedSilence = measureLoudness([withSilence, withSilence], sampleRate).integrated;
    ok(`${sampleRate} Hz: silence before and after does not lower the reading`, near(gatedSilence, -23, 0.1), `${gatedSilence.toFixed(3)} LUFS`);
    const withQuiet = new Float32Array(x.length * 2); withQuiet.set(sine(sampleRate, 20, -43)); withQuiet.set(x, x.length);
    const gatedQuiet = measureLoudness([withQuiet, withQuiet], sampleRate).integrated;
    ok(`${sampleRate} Hz: a stretch 20 dB down is gated out`, near(gatedQuiet, -23, 0.1), `${gatedQuiet.toFixed(3)} LUFS`);
    // a stretch only 6 dB down stays in: the mean of the two powers, −23 + 10·log10((1 + 10^−0.6) / 2) = −25.04
    const withSofter = new Float32Array(x.length * 2); withSofter.set(sine(sampleRate, 20, -29)); withSofter.set(x, x.length);
    const ungated = measureLoudness([withSofter, withSofter], sampleRate).integrated;
    ok(`${sampleRate} Hz: a stretch 6 dB down is counted`, near(ungated, -23 + 10 * Math.log10((1 + Math.pow(10, -0.6)) / 2), 0.1), `${ungated.toFixed(3)} LUFS`);
    // per-beat loudness takes the other path through the code: same integrated value, and every beat of a steady tone reads the same
    const withBeats = measureLoudness([x, x], sampleRate, { bpm: 120, anchor: 1000 });
    const beatsFine = withBeats.beats.length === Math.floor((x.length - 1000) / (sampleRate / 2)) && withBeats.beats.every((v, k) => k === 0 || near(v, -23, 0.1));
    ok(`${sampleRate} Hz: with a grid, the same reading and one value per beat`, near(withBeats.integrated, stereo.integrated, 0.01) && beatsFine, `${withBeats.integrated.toFixed(3)} LUFS, ${withBeats.beats.length} beats`);
  }
  const silent = measureLoudness([new Float32Array(48000 * 3), new Float32Array(48000 * 3)], 48000);
  ok("complete silence reads −Infinity with a peak of 0", silent.integrated === -Infinity && silent.peak === 0);
  const brief = measureLoudness([sine(48000, 0.2, -23), sine(48000, 0.2, -23)], 48000).integrated;
  ok("a clip shorter than one 400 ms block still gets a reading", near(brief, -23, 0.5), `${brief.toFixed(2)} LUFS`);
}

// ---------------------------------------------------------------- BeatGrid
console.log("===== beatgrid.js =====");
{
  const SR = 44100, g = new BeatGrid(120, 1000, SR, { beatsPerBar: 4, barOffset: 1 }), L = SR / 2;
  ok("straight grid: beat length, positions and beat numbers", g.beatLength === L && g.positionOf(0) === 1000 && g.positionOf(3) === 1000 + 3 * L && g.positionOf(-2) === 1000 - 2 * L
    && near(g.beatAt(1000 + 2.5 * L), 2.5, 1e-9) && near(g.beatAt(0), -1000 / L, 1e-9) && !g.variable);
  ok("beatAt and positionOf undo each other", [-3.25, 0, 0.5, 7, 123.75].every((b) => near(g.beatAt(g.positionOf(b)), b, 1e-9)));
  ok("phase, nearest, floor, next", near(g.phaseAt(1000 + 2.25 * L), 0.25, 1e-9) && near(g.phaseAt(1000 - 0.25 * L), 0.75, 1e-9) && g.nearest(1000 + 2.4 * L) === 1000 + 2 * L
    && g.nearest(1000 + 2.6 * L) === 1000 + 3 * L && g.floor(1000 + 2.9 * L) === 1000 + 2 * L && g.floor(1000 + 2 * L) === 1000 + 2 * L && g.next(1000 + 2 * L) === 1000 + 3 * L && g.next(1000 + 2.9 * L) === 1000 + 3 * L);
  ok("span, beatLengthAt, bpmAt", near(g.span(5000, 4), 4 * L, 1e-6) && near(g.span(5000, -1.5), -1.5 * L, 1e-6) && g.beatLengthAt(99999) === L && g.bpmAt(99999) === 120);
  ok("bars: beat 1 starts bar 0", g.barAt(g.positionOf(1)) === 0 && g.barAt(g.positionOf(7)) === 1.5 && g.positionOfBar(2) === g.positionOf(9)
    && g.nextBar(g.positionOf(1)) === g.positionOf(5) && g.nextBar(g.positionOf(4.9)) === g.positionOf(5));
  const noBars = new BeatGrid(120, 0, SR);
  ok("bars unknown: null", noBars.barOffset === null && noBars.barAt(5000) === null && noBars.positionOfBar(1) === null && noBars.nextBar(0) === null);
  ok("barOffset wraps into the bar; an odd beatsPerBar falls back to 4", new BeatGrid(120, 0, SR, { beatsPerBar: 3, barOffset: -1 }).barOffset === 2 && new BeatGrid(120, 0, SR, { beatsPerBar: 3, barOffset: 7 }).barOffset === 1
    && new BeatGrid(120, 0, SR, { beatsPerBar: 0 }).beatsPerBar === 4 && new BeatGrid(120, 0, SR, { beatsPerBar: 2.5 }).beatsPerBar === 4 && new BeatGrid(120, 0, SR, { beatsPerBar: 17 }).beatsPerBar === 4);
  ok("bad arguments throw; an anchor that is not a number counts as 0", throws(() => new BeatGrid(0, 0, SR)) && throws(() => new BeatGrid(NaN, 0, SR)) && throws(() => new BeatGrid(Infinity, 0, SR))
    && throws(() => new BeatGrid(120, 0, 0)) && new BeatGrid(120, NaN, SR).anchor === 0 && new BeatGrid(120, undefined, SR).anchor === 0);
  const moved = g.shifted(-250), doubled = g.withBpm(240);
  ok("shifted moves every beat and keeps the bars", moved.positionOf(3) === g.positionOf(3) - 250 && moved.barOffset === 1 && moved.beatsPerBar === 4 && moved.bpm === 120);
  ok("withBpm keeps beat 0 and drops the bars", doubled.positionOf(0) === 1000 && doubled.beatLength === L / 2 && doubled.barOffset === null && doubled.beatsPerBar === 4);
  ok("toJSON / toData", JSON.stringify(g) === JSON.stringify({ bpm: 120, anchor: 1000, beatsPerBar: 4, barOffset: 1, variable: false }) && g.toData().beats === null);

  // per-beat grid: beats 100 apart, then 200 apart
  const beats = [1000, 1100, 1200, 1400, 1600], v = new BeatGrid(999, 5, SR, { beats, barOffset: 0 });
  ok("per-beat grid: anchor and averages come from the beats", v.variable && v.anchor === 1000 && v.beatLength === 150 && near(v.bpm, (60 * SR) / 150, 1e-9));
  ok("per-beat grid: interpolates between beats", v.positionOf(1.5) === 1150 && v.positionOf(2.5) === 1300 && v.beatAt(1300) === 2.5 && v.beatAt(1100) === 1 && beats.every((p, k) => v.beatAt(p) === k && v.positionOf(k) === p));
  ok("per-beat grid: extends with the beat length at each end", v.positionOf(-2) === 800 && v.beatAt(800) === -2 && v.positionOf(6) === 2000 && v.beatAt(2000) === 6);
  ok("per-beat grid: local beat length and tempo", v.beatLengthAt(1050) === 100 && v.beatLengthAt(1500) === 200 && v.beatLengthAt(0) === 100 && v.beatLengthAt(5000) === 200 && near(v.bpmAt(1500), (60 * SR) / 200, 1e-9)
    && v.span(1150, 1) === 150 && v.span(1300, -1) === -150);
  ok("per-beat grid: floor, next, nearest, bars", v.floor(1399) === 1200 && v.next(1200) === 1400 && v.nearest(1290) === 1200 && v.nearest(1310) === 1400 && v.nextBar(1000) === 1600 && v.barAt(1200) === 0.5);
  const twice = v.withBpm(v.bpm * 2), half = v.withBpm(v.bpm / 2), other = v.withBpm(100);
  ok("per-beat grid: ×2 puts a beat between every two, ÷2 keeps every other one, anything else gives a straight grid",
    twice.variable && Array.from(twice.beats).join() === "1000,1050,1100,1150,1200,1300,1400,1500,1600" && half.variable && Array.from(half.beats).join() === "1000,1200,1600" && !other.variable && other.anchor === 1000 && other.bpm === 100);
  ok("per-beat grid: shifted and toData carry the beats, toJSON leaves them out", Array.from(v.shifted(10).beats).join() === "1010,1110,1210,1410,1610" && v.toData().beats.join() === beats.join() && !("beats" in v.toJSON()) && v.toJSON().variable === true);
  ok("beats that cannot be a grid (one beat, not increasing, not finite) give a straight grid", [[1000], [1000, 1000, 1100], [1000, 900], [1000, NaN, 1200], "x", null].every((bad) => { const s = new BeatGrid(120, 7, SR, { beats: bad }); return !s.variable && s.anchor === 7 && s.bpm === 120; }));
  ok("wrapHalf wraps into [−0.5, 0.5)", wrapHalf(0.25) === 0.25 && wrapHalf(0.75) === -0.25 && wrapHalf(-0.75) === 0.25 && wrapHalf(0.5) === -0.5 && wrapHalf(3) === 0);
}

// ---------------------------------------------------------------- the double-tempo step of beat detection
console.log("===== beat-detect.js: the double-tempo step =====");
{
  // A drum machine at 22.05 kHz (the rate the player analyses at): kick, snare, hat on a grid of half beats. Both patterns are drum & bass at 174 that the first pass
  // measures at 87 and the learned model doubles. They were picked by trying patterns; a retrained model (analysis/tempo-octave-model.js) may want other ones.
  const SR = 22050;
  const drums = (bpm, seconds, pattern) => {
    const n = Math.round(SR * seconds), x = new Float32Array(n), step = ((60 / bpm) * SR) / 2;
    let seed = 5; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
    for (let s = 0; s * step < n; s++) {
      const at = Math.round(s * step);
      for (const voice of pattern[s % pattern.length]) {
        if (voice === "k") for (let i = 0; i < 3000 && at + i < n; i++) x[at + i] += 0.8 * Math.sin((2 * Math.PI * (50 + 60 * Math.exp(-i / 300)) * i) / SR) * Math.exp(-i / 1200);
        if (voice === "s") { let lp = 0, lp2 = 0; for (let i = 0; i < 3500 && at + i < n; i++) { const w = rnd(); lp += 0.35 * (w - lp); lp2 += 0.08 * (w - lp2); x[at + i] += 0.6 * (lp - lp2) * Math.exp(-i / 900); } }
        if (voice === "h") { let prev = 0; for (let i = 0; i < 800 && at + i < n; i++) { const w = rnd(); x[at + i] += 0.2 * (w - prev) * Math.exp(-i / 200); prev = w; } }
      }
    }
    return x;
  };
  const detect = (x, options) => detectBeatgrid([x], SR, { envelope: onsetEnvelope([x], SR), ...options });
  const show = (g) => (g ? `${g.bpm.toFixed(1)} BPM, ${g.beatsPerBar} to the bar${g.octaveFrom ? `, doubled from ${g.octaveFrom.toFixed(1)}` : ""}` : "nothing");

  // maxDoubled: the model's doubling stops at the same tempo as the alternative of an unclear 2× pair
  const straight = drums(174, 60, ["kh", "h", "sh", "h", "h", "kh", "sh", "h"]);
  const first = detect(straight, {}), doubled = detect(straight, { octave: true }), capped = detect(straight, { octave: true, maxDoubled: 170 }), exact = detect(straight, { octave: true, maxDoubled: 174 });
  ok("without the double-tempo step the pattern measures 87", !!first && near(first.bpm, 87, 0.5) && first.octaveFrom === undefined, show(first));
  ok("the double-tempo step doubles it to 174", !!doubled && near(doubled.bpm, 174, 1) && near(doubled.octaveFrom, 87, 0.5) && near(doubled.alternative, 87, 0.5), show(doubled));
  ok("maxDoubled below twice the tempo: not doubled", !!capped && near(capped.bpm, 87, 0.5) && capped.octaveFrom === undefined, `maxDoubled 170: ${show(capped)}`);
  ok("maxDoubled at exactly twice the tempo: doubled", !!exact && near(exact.bpm, 174, 1) && near(exact.octaveFrom, 87, 0.5), `maxDoubled 174: ${show(exact)}`);

  // The second run starts from the caller's beatsPerBar. This pattern repeats every 6 beats of 174: at 87 the metre step hears 3 to the bar,
  // at 174 it hears nothing clearer than 4, and what is reported then is what the caller gave, not the 3 of the first run
  const sixes = drums(174, 40, ["kh", "kh", "s", "", "", "h", "kh", "h", "h", "kh", "sh", "k"]);
  const slow = detect(sixes, { meter: true });
  ok("the first run hears 3 to the bar at 87", !!slow && near(slow.bpm, 87, 0.5) && slow.beatsPerBar === 3, show(slow));
  for (const given of [4, 5]) {
    const g = detect(sixes, { meter: true, octave: true, beatsPerBar: given });
    ok(`doubled, and the bar is the caller's ${given}`, !!g && near(g.bpm, 174, 1) && near(g.octaveFrom, 87, 0.5) && g.beatsPerBar === given, show(g));
  }
}

console.log(`\n${fail === 0 ? "all passed" : fail + " failed"}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
