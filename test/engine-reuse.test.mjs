// engine-reuse.test.mjs — one engine used for seek after seek (the render thread clears it with reset() and sets the ratios again, rather than creating a new one each time).
// What comes out must equal a newly created engine with the same parameters, sample for sample, whatever the engine was doing before:
// other ratios (a different analysis window and hop), a pitch change it had not finished gliding to, other formant settings.
// usage: node test/engine-reuse.test.mjs [js|wasm]
import fs from "node:fs";
import { ProEngine, ProEngineWasm } from "../engine/index.js";

const BACKEND = process.argv[2] === "wasm" ? "wasm" : "js";
const wasmModule = BACKEND === "wasm" ? new WebAssembly.Module(fs.readFileSync(new URL("../engine/pro-engine.wasm", import.meta.url))) : null;
const make = (options) => (wasmModule ? new ProEngineWasm(wasmModule, options) : new ProEngine(options));
const SR = 48000;
let pass = 0, fail = 0;

// a signal with attacks and a moving pitch, different in the two channels
const signal = (seed, sec) => {
  const n = Math.round(SR * sec), l = new Float32Array(n), r = new Float32Array(n);
  let s = seed >>> 0;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296 - 0.5);
  for (let i = 0; i < n; i++) {
    const t = i / SR, beat = (t * 3) % 1, env = Math.exp(-beat * 9);
    l[i] = 0.3 * Math.sin(2 * Math.PI * (220 + 40 * Math.sin(t * 2)) * t) + 0.25 * env * rnd();
    r[i] = 0.3 * Math.sin(2 * Math.PI * (331 + 30 * Math.cos(t * 3)) * t) + 0.2 * env * rnd();
  }
  return [l, r];
};
const feed = (eng, src, change = null) => {
  const out = [];
  for (let at = 0, k = 0; at + 512 <= src[0].length; at += 512, k++) {
    if (change && k === change.at) change.apply(eng);
    for (let c = 0; c < 2; c++) eng.push(c, src[c].subarray(at, at + 512), 512);
    eng.pump();
    const m = eng.available();
    if (m) out.push(eng.read(0, m), eng.read(1, m));
  }
  return out.flatMap((p) => Array.from(p));
};
const same = (a, b) => { if (a.length !== b.length || !a.length) return Infinity; let d = 0; for (let i = 0; i < a.length; i++) d = Math.max(d, Math.abs(a[i] - b[i])); return d; };

const A = signal(1, 3), B = signal(7, 3);
const st = (n) => Math.pow(2, n / 12);
const cases = [
  ["same ratios", { timeRatio: 1 / 1.07, pitchRatio: st(3) }, { timeRatio: 1 / 1.07, pitchRatio: st(3) }],
  ["slow down → speed up (another window and hop)", { timeRatio: 2, pitchRatio: 1 }, { timeRatio: 1 / 1.6, pitchRatio: 1 }],
  ["speed up → slow down, pitch moved", { timeRatio: 1 / 2.5, pitchRatio: st(-5) }, { timeRatio: 1.8, pitchRatio: st(7) }],
  ["unity → shifted", { timeRatio: 1, pitchRatio: 1 }, { timeRatio: 1, pitchRatio: st(-12) }],
  ["extreme → unity", { timeRatio: 6, pitchRatio: st(12) }, { timeRatio: 1, pitchRatio: 1 }],
];
console.log(`===== engine reuse (${BACKEND}) =====`);
for (const [name, before, after] of cases) {
  for (const formant of [{ formantSemitones: 0, formantEnabled: false }, { formantSemitones: 2, formantEnabled: true, formantStrength: 0.7 }]) {
    const used = make({ channels: 2, sampleRate: SR, ...before, formantSemitones: -3, formantEnabled: true });
    // before the reset: partway through, the ratios move again, so the engine is left gliding to a pitch it has not reached
    feed(used, A, { at: 200, apply: (e) => e.setRatios(before.timeRatio * 1.1, before.pitchRatio * st(2)) });
    used.reset();
    used.setRatios(after.timeRatio, after.pitchRatio);
    used.setFormantSemitones(formant.formantSemitones); used.setFormantEnabled(formant.formantEnabled); used.setFormantStrength(formant.formantStrength ?? 1);
    const fresh = make({ channels: 2, sampleRate: SR, ...after, ...formant });
    // afterwards both get the same mid-stream change too
    const change = { at: 120, apply: (e) => e.setRatios(after.timeRatio * 0.9, after.pitchRatio) };
    const d = same(feed(used, B, change), feed(fresh, B, change));
    const ok = d === 0;
    ok ? pass++ : fail++;
    console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}, formant ${formant.formantEnabled ? "on" : "off"}: largest difference ${d}`);
  }
}
console.log(fail ? `\nsome failed  (${pass} passed, ${fail} failed)` : `\nall passed  (${pass} passed)`);
process.exit(fail ? 1 : 0);
