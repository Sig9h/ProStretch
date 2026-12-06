// pro-engine.test.mjs — self-checks of the Pro engine (run once per implementation)
// usage: node test/pro-engine.test.mjs [js|wasm]
import fs from "node:fs";
import { createProEngine as make, renderOffline as render, useProWasm, proBackend } from "../engine/index.js";

const BACKEND = process.argv[2] === "wasm" ? "wasm" : "js";
if (BACKEND === "wasm") useProWasm(fs.readFileSync(new URL("../engine/pro-engine.wasm", import.meta.url)));
if (proBackend() !== BACKEND) throw new Error(`asked for the ${BACKEND} implementation, the engine would use ${proBackend()}`);

const SR = 48000;
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${name}${detail ? "  " + detail : ""}`);
  cond ? pass++ : fail++;
};
const tone = (f, sec, amp = 0.5) => {
  const n = Math.round(SR * sec), x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin(2 * Math.PI * f * i / SR);
  return x;
};
const stereo = (x) => [x, x];
const zcHz = (y, skip = 0.3, sec = 0.3) => {
  const i0 = Math.round(skip * SR), n = Math.round(sec * SR);
  let c = 0;
  for (let i = i0 + 1; i < i0 + n; i++) if ((y[i - 1] < 0) !== (y[i] < 0)) c++;
  return c / (2 * sec);
};
const maxAbs = (a) => { let m = 0; for (let i = 0; i < a.length; i++) { const v = Math.abs(a[i]); if (v > m) m = v; } return m; };
const finite = (a) => a.every(Number.isFinite);
const RT_MIN = 2.0; // minimum real-time factor (below 1.0 audio drops out; 2× margin)

console.log(`===== Pro engine (${BACKEND} implementation) =====`);

// 1) identity: correlation, no NaN
{
  const x = tone(440, 3);
  const out = render(stereo(x), { sampleRate: SR, tempo: 1, pitchSemitones: 0 });
  const lag = 4098, m = Math.min(x.length - lag, out[0].length - lag, SR * 2);
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let i = 0; i < m; i++) { const a = x[i], b = out[0][i + lag]; sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; }
  const corr = (sab - sa * sb / m) / Math.sqrt((saa - sa * sa / m) * (sbb - sb * sb / m) + 1e-20);
  ok("identity 440Hz correlation", corr > 0.99, `corr=${corr.toFixed(4)} lag=${lag}`);
  ok("identity without NaN", finite(out[0]) && finite(out[1]));
}

// 2) length law: what the engine produces is as long as what went in ÷ tempo, whatever the pitch.
//    Measured on the engine's raw output (normalizeLength: false). What went in = the input + the zeros offline rendering pads to push out the tail
//    (one window + two hops); the engine works in whole frames, so the count may be up to one analysis hop of input short.
for (const [tempo, pitch] of [[1, 0], [0.5, 0], [2, 0], [0.25, 0], [1, 12], [1, -12], [0.5, 12], [4, 0], [1.37, 3.3], [0.1, -7]]) {
  const x = tone(440, 2);
  const out = render(stereo(x), { sampleRate: SR, tempo, pitchSemitones: pitch, normalizeLength: false });
  const probe = make({ channels: 2, sampleRate: SR, timeRatio: 1 / tempo, pitchRatio: Math.pow(2, pitch / 12) });
  const exp = (x.length + probe.frameSize + 2 * probe.analysisHop) / tempo, slack = probe.analysisHop / tempo + 2;
  ok(`length tempo=${tempo} pitch=${pitch}`, out[0].length <= exp + 2 && out[0].length >= exp - slack && out[1].length === out[0].length,
    `${out[0].length} vs ${Math.round(exp)} (may be up to ${Math.round(slack)} short)`);
}
// offline rendering's own promise (export needs a predictable length): by default the result is padded / trimmed to exactly input length ÷ tempo, and still carries the sound
for (const [tempo, pitch] of [[1, 0], [0.8, 5], [3, -4]]) {
  const x = tone(440, 2), out = render(stereo(x), { sampleRate: SR, tempo, pitchSemitones: pitch }), exp = Math.round(x.length / tempo);
  const tail = out[0].subarray(exp - Math.round(0.2 * SR), exp - Math.round(0.05 * SR));
  ok(`offline length tempo=${tempo} pitch=${pitch}`, out[0].length === exp && maxAbs(tail) > 0.2, `${out[0].length} vs ${exp}, peak near the end ${maxAbs(tail).toFixed(2)}`);
}

// 3) pitch preservation / transposition
for (const [tempo, pitch, f] of [[1, 0, 440], [0.5, 0, 440], [2, 0, 440], [1, 12, 880], [1, -12, 220]]) {
  const x = tone(440, 2);
  const out = render(stereo(x), { sampleRate: SR, tempo, pitchSemitones: pitch });
  const hz = zcHz(out[0]);
  ok(`pitch tempo=${tempo} pitch=${pitch} → ${f}Hz`, Math.abs(hz - f) / f < 0.02, `measured ${hz.toFixed(1)}Hz`);
}

// 4) no NaN / no dead values across the parameter grid (0.05 = the slowest tempo the player offers; with the pitch up the analysis hop is down to a few samples)
{
  const x = tone(330, 1, 0.4), short = x.subarray(0, SR / 4);
  let bad = 0, silent = 0, cases = 0;
  for (const tempo of [0.05, 0.25, 0.5, 1, 1.5, 2, 4]) {
    for (const pitch of [-12, -5, 0, 7, 12, 24]) {
      const out = render(stereo(tempo < 0.1 ? short : x), { sampleRate: SR, tempo, pitchSemitones: pitch });
      cases++;
      if (!finite(out[0]) || !finite(out[1])) bad++;
      if (maxAbs(out[0]) < 1e-3) silent++;
    }
  }
  ok(`${cases} parameter sets without NaN`, bad === 0, `${bad}/${cases} sets abnormal`);
  ok(`${cases} parameter sets without silence`, silent === 0, `${silent}/${cases} sets silent`);
}

// 5) real-time margin (m<1 is where an O(n²) path would show)
{
  const x = tone(440, 8);
  for (const [tempo, pitch] of [[1, 0], [1, -3], [1, -12], [1.2, 0], [2, 0], [0.5, 0]]) {
    const t0 = performance.now();
    const out = render(stereo(x), { sampleRate: SR, tempo, pitchSemitones: pitch });
    const ms = performance.now() - t0;
    const rt = (out[0].length / SR) / (ms / 1000);
    ok(`real-time headroom tempo=${tempo} pitch=${pitch}`, rt >= RT_MIN, `${rt.toFixed(2)}× (minimum ${RT_MIN}×)`);
  }
}

// 6) the formant path (side chain on) does not blow up
{
  const x = tone(440, 3, 0.4);
  for (const fst of [-12, -6, 6, 12]) {
    const t0 = performance.now();
    const out = render(stereo(x), { sampleRate: SR, tempo: 1.5, pitchSemitones: -2, formantSemitones: fst });
    const ms = performance.now() - t0;
    const rt = (out[0].length / SR) / (ms / 1000);
    ok(`formant ${fst}st without NaN`, finite(out[0]), `${rt.toFixed(2)}× real time`);
  }
}

// 7) hop switching: the input fed to the vocoder must be continuous (no repeats, no drops), and the progress count must match actual consumption
{
  const n = SR * 2, x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = (i + 1) / n;          // ramp: every sample value is unique, so any repeat or drop can be located
  // the stretch ratio lands in each of the four analysis hops in turn: ≤2.2 → 512, ≤3.2 → 256, ≤5.2 → 128, larger → 64
  const tempos = [1, 0.4, 0.25, 0.15, 0.4, 1, 0.15, 1];
  const eng = make({ channels: 1, sampleRate: SR, timeRatio: 1, pitchRatio: 1, formantEnabled: false });
  const firstHop = eng.analysisHop, blocks = [], hops = new Set();
  // record each block of input fed to the vocoder (only the JS implementation can be observed from outside; the wasm one is covered by the progress counts and the equivalence test)
  if (eng.vocoder) {
    const frame = eng.vocoder.frame.bind(eng.vocoder);
    eng.vocoder.frame = () => { blocks.push(eng.vocoder.inputBlock[0].slice(0, eng.vocoder.analysisHop)); frame(); };
  }
  let fed = 0;
  for (let step = 0; fed + 300 <= n; step++) {
    if (step % 40 === 0) eng.setRatios(1 / tempos[(step / 40) % tempos.length], 1);
    eng.push(0, x.subarray(fed, fed + 300), 300);
    fed += 300;
    eng.pump();
    eng.read(0, eng.available());
    hops.add(eng.analysisHop);
  }
  // the vocoder should receive: one hop of zeros at the very start (the engine's inherent one-frame delay) + the input unchanged
  let delivered = 0, firstBad = -1;
  for (const block of blocks) for (let i = 0; i < block.length; i++, delivered++) {
    const want = delivered < firstHop ? 0 : x[delivered - firstHop];
    if (firstBad < 0 && block[i] !== want) firstBad = delivered;
  }
  ok("hop switching covers all four steps", hops.size === 4, `hops seen: ${[...hops].sort((a, b) => a - b).join("/")}`);
  if (eng.vocoder) ok("input continuous across hop switches", firstBad < 0, firstBad < 0 ? `${delivered} samples checked one by one` : `mismatch from sample ${firstBad}`);
  const accounted = (eng.consumedIn - firstHop) + eng.stagedInput + eng.queuedInput;
  ok("progress counts exact across hop switches", accounted === fed, `consumed+staged+queued = ${accounted}, actually pushed ${fed}`);
}

// 8) stretch-ratio changes: phases of old and new frames must join, and the level must not collapse over the few tens of ms of overlap
{
  const n = SR * 5, x = new Float32Array(n);
  for (let i = 0; i < n; i++) { const t = i / SR; x[i] = 0.2 * Math.sin(2 * Math.PI * 220 * t) + 0.15 * Math.sin(2 * Math.PI * 554.37 * t) + 0.12 * Math.sin(2 * Math.PI * 1318.5 * t); }
  for (const [label, t0, p0, t1, p1] of [["tempo 1 → 0.9", 1, 0, 0.9, 0], ["tempo 1 → 1.5", 1, 0, 1.5, 0], ["pitch 0 → +1", 1, 0, 1, 1], ["tempo 0.5 → 0.44 (across a hop step)", 0.5, 0, 0.44, 0]]) {
    const eng = make({ channels: 1, sampleRate: SR, timeRatio: 1 / t0, pitchRatio: Math.pow(2, p0 / 12), formantEnabled: false });
    const parts = []; let produced = 0, changeAt = -1;
    for (let fed = 0; fed + 256 <= n; fed += 256) {
      if (fed === 256 * 375) { eng.setRatios(1 / t1, Math.pow(2, p1 / 12)); changeAt = produced + eng.available(); }
      eng.push(0, x.subarray(fed, fed + 256), 256);
      eng.pump();
      const m = eng.available();
      if (m) { parts.push(eng.read(0, m)); produced += m; }
    }
    const y = new Float32Array(produced); let off = 0; for (const part of parts) { y.set(part, off); off += part.length; }
    const level = (from) => { let e = 0; for (let i = from; i < from + 480; i++) e += y[i] * y[i]; return 10 * Math.log10(e / 480 + 1e-30); };
    const before = []; for (let s = changeAt - 48000 * 0.5; s < changeAt - 4800; s += 480) before.push(level(Math.round(s)));
    before.sort((a, b) => a - b);
    let dip = 0; for (let s = changeAt; s < changeAt + 48000 * 0.25; s += 480) dip = Math.min(dip, level(s) - before[before.length >> 1]);
    ok(`level does not collapse after ${label}`, dip > -1.2, `deepest ${dip.toFixed(1)} dB`);
  }
}

// reset(): after processing one stretch, reset and process another; the result must equal a freshly created engine with the same parameters, sample for sample
{
  const x = tone(330, 4), y = tone(523, 4, 0.3);
  const options = { channels: 2, sampleRate: SR, timeRatio: 1 / 1.07, pitchRatio: Math.pow(2, 3 / 12), formantSemitones: 1 };
  const feed = (eng, src) => {
    const parts = [];
    for (let at = 0; at + 512 <= src.length; at += 512) {
      for (let c = 0; c < 2; c++) eng.push(c, src.subarray(at, at + 512), 512);
      eng.pump();
      const m = eng.available();
      if (m) parts.push([eng.read(0, m), eng.read(1, m)]);
    }
    return parts.flatMap((p) => Array.from(p[0]).concat(Array.from(p[1])));
  };
  const reused = make(options);
  feed(reused, x);
  reused.reset();
  const a = feed(reused, y), b = feed(make(options), y);
  let diff = a.length === b.length ? 0 : Infinity;
  for (let i = 0; i < a.length && diff < Infinity; i++) diff = Math.max(diff, Math.abs(a[i] - b[i]));
  ok("after reset() identical sample for sample to a new engine", diff === 0 && a.length > 0, `largest difference ${diff}, lengths ${a.length} / ${b.length}`);
}

// formant off → on: while the stage is off the envelope is not followed, so switching it on must start from the sound of that moment.
// A voiced sound whose resonance moves from 700 Hz to 2600 Hz during the off time; once the frames from before the switch have left the window (40 ms),
// the result must sit on a render that had the formant on all along. With the envelope of the old resonance it is about 24 dB below the signal, far above the limit.
{
  const n = SR * 3, x = new Float32Array(n), change = Math.round(1.5 * SR);
  for (let h = 1; h <= 40; h++) {
    const f = 150 * h, early = 1 / (1 + ((f - 700) / 200) ** 2), late = 1 / (1 + ((f - 2600) / 300) ** 2);
    for (let i = 0; i < n; i++) x[i] += 0.25 * (i < change ? early : late) * Math.sin((2 * Math.PI * f * i) / SR + h * h);
  }
  const run = (offBlock, onBlock) => {
    const eng = make({ channels: 1, sampleRate: SR, timeRatio: 1, pitchRatio: Math.pow(2, 5 / 12), formantPreserve: true });
    const parts = []; let produced = 0, onAt = -1;
    for (let block = 0; (block + 1) * 256 <= n; block++) {
      if (block === offBlock) eng.setFormantEnabled(false);
      if (block === onBlock) { eng.setFormantEnabled(true); onAt = produced + eng.available(); }
      eng.push(0, x.subarray(block * 256, (block + 1) * 256), 256);
      eng.pump();
      const m = eng.available();
      if (m) { parts.push(eng.read(0, m)); produced += m; }
    }
    const y = new Float32Array(produced); let off = 0; for (const part of parts) { y.set(part, off); off += part.length; }
    return { y, onAt };
  };
  const toggled = run(188, 375), always = run(-1, -1);               // off at 1 s, on at 2 s
  const from = toggled.onAt + Math.round(0.04 * SR), to = toggled.onAt + Math.round(0.16 * SR);
  let difference = 0, signal = 0;
  for (let i = from; i < to; i++) { const d = toggled.y[i] - always.y[i]; difference += d * d; signal += always.y[i] * always.y[i]; }
  const distance = 10 * Math.log10(difference / signal + 1e-30);
  ok("formant off → on starts from the sound of that moment", toggled.onAt > 0 && signal > 0 && distance < -40, `40–160 ms after switching on: ${distance.toFixed(1)} dB from an always-on render (limit −40)`);
}

console.log(`\n${fail === 0 ? "all passed" : fail + " failed"}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
