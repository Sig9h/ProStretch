// formant-shift-check.mjs — measures whether, when pitch-shifting, the formants stay in place (formant on) / follow the pitch (formant off)
// The measurement (formant-measure.mjs) reads the envelope off the harmonics, and a vowel has only one harmonic every 150–300 Hz to read it from:
// on a vowel synthesised at the new pitch with its formants exactly where they should be it still reports a few percent of shift (up to about 10%).
// So each render is held against that synthesised vowel measured the same way, not against the nominal factor; both are printed.
import { renderOffline } from "../engine/index.js";
import { vowel, measureShift } from "./formant-measure.mjs";

const SR = 48000;
const dry = vowel(150);

function render(pitchSt, preserve) {
  // the formant master switch: on = formants stay in place when pitch-shifting (preserve), off = no processing, formants follow the pitch
  return renderOffline([dry], {
    sampleRate: SR, tempo: 1, pitchSemitones: pitchSt, formantSemitones: 0, formantEnabled: preserve,
  })[0];
}

const cases = [
  { pitch: 0, preserve: false, label: "pitch 0                  " },
  { pitch: 12, preserve: false, label: "pitch +12 (no preserve)  " },
  { pitch: 12, preserve: true, label: "pitch +12 (preserve)     " },
  { pitch: 5, preserve: false, label: "pitch +5  (no preserve)  " },
  { pitch: 5, preserve: true, label: "pitch +5  (preserve)     " },
  { pitch: -5, preserve: false, label: "pitch -5  (no preserve)  " },
  { pitch: -5, preserve: true, label: "pitch -5  (preserve)     " },
];

const FORMANTS = [[700, 170, 1.0], [1200, 190, 0.6], [2600, 300, 0.32]];
let fail = 0;
for (const c of cases) {
  const y = render(c.pitch, c.preserve);
  const r = measureShift(dry, y);
  // the ideal result: the vowel at the new pitch, its formants in place (preserve) or moved by the pitch ratio along with their widths (no preserve)
  const ratio = Math.pow(2, c.pitch / 12), nominal = c.preserve ? 1 : ratio;
  const ideal = vowel(150 * ratio, FORMANTS.map(([centre, width, gain]) => [centre * nominal, width * nominal, gain]));
  const want = measureShift(dry, ideal);
  const err = (r / want - 1) * 100;
  // at ±12 semitones f0 is only 75/300 Hz and the envelope measurement is at its coarsest: loosen the criterion
  const tol = Math.abs(c.pitch) >= 12 ? 20 : 10;
  const ok = Math.abs(err) <= tol;                          // a shift outside the range measureShift searches comes back as NaN and fails here
  if (!ok) fail++;
  const show = (v) => (Number.isNaN(v) ? "outside the range searched" : `x${v.toFixed(3)}`);
  console.log(`${c.label} measured ${show(r)}  the ideal vowel measures ${show(want)} (nominal x${nominal.toFixed(3)})  ${Number.isNaN(err) ? "" : `error ${err.toFixed(1)}%  `}${ok ? "OK" : "FAIL"}`);
}
console.log(fail === 0 ? "\nPRESERVE OK" : `\nPRESERVE FAIL (${fail})`);
process.exit(fail === 0 ? 0 : 1);
