// metronome-e2e.mjs — metronome end to end: the real worklet (audio/stretch-worklet.js) + render thread (audio/render-worker.js) + metronome (player/audio/metronome.js),
// running in simulated time (messages between the two threads arrive two quanta late). The source is a click track (one every 0.5 s from 0.25 s), with the metronome's grid exactly on it;
// every click the metronome ends up keeping (not cancelled) is compared with the moment that beat really comes out of the worklet.
// Scenarios: steady, one tempo step, turning the tempo (40 steps in 0.4 s), a jump after turning, transposition, seeking, pause and resume, 20 seeks in a row (slower messages), A–B loops that are not a whole number of beats long.
// Time is simulated on both sides (see test/worklet-chain.mjs), so the render thread buffers as it does in a browser (less for a moment after each tempo step).
// part of npm test (a few seconds). On its own: node test/player/metronome-e2e.mjs [-v] (-v lists the clicks that are far off)
// the case to guard against: progress going backwards on a tempo change, which the metronome takes for "a jump"; in a real browser that means five clicks in a row (11–29 ms apart) when turning the tempo, and two when turning it back
import { SR, msgs, connect, makePair } from "../worklet-chain.mjs";
// worker ↔ worklet: messages delivered with a delay (like a real thread), so the worker renders ahead asynchronously
const queue = [];
let nowQ = 0;
const delayedPair = (delayQ) => makePair((deliver) => queue.push({ q: nowQ + delayQ, f: deliver }));
// the metronome's timer is driven by hand: _tick is called every 40 ms (simulated time)
globalThis.setInterval = () => 1;
globalThis.clearInterval = () => {};
const { Metronome } = await import("../../player/audio/metronome.js");

const DUR = 60, n = SR * DUR, src = new Float32Array(n), beats = [];
let seed = 7; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5);
for (let i = 0; i < n; i++) src[i] = 0.002 * rnd();
for (let t = 0.25; t < DUR - 0.05; t += 0.5) { beats.push(t); const s = Math.round(t * SR); for (let j = 0; j < SR * 0.02; j++) src[s + j] += 0.8 * rnd() * 2 * Math.exp(-j / (SR * 0.004)); }

function run(events, { tempo = 1, label = "", delay = 2 } = {}) {
  queue.length = 0; nowQ = 0; globalThis.currentTime = 0;
  let jump = 0, lastGain = null;
  // messages between the two threads arrive a few quanta late (2 by default, about 5 ms)
  const proc = connect({ channels: 2, tempo, pitchSemitones: 0, formantSt: 0 }, { channels: [src.slice(), src.slice()], jump: ++jump }, delayedPair(delay));
  // fake player for the metronome
  const ctx = { get currentTime() { return globalThis.currentTime; },
    createOscillator: () => ({ type: "", frequency: { value: 0 }, connect: (g) => g, start() {}, stop() {} }),
    createGain: () => { const g = { gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (x) => x, disconnect() { g.dead = true; } }; lastGain = g; return g; } };
  const player = { ctx, playing: false, clickBus: {}, duration: DUR };
  const metro = new Metronome(player);
  const clicks = [];
  const oc = metro._click.bind(metro);
  metro._click = (when, accent, time) => { lastGain = null; oc(when, accent, time); clicks.push({ when: Math.max(globalThis.currentTime, when), time, c: { g: lastGain || {} }, schedAt: globalThis.currentTime }); };
  metro.setGrid({ bpm: 120, anchor: 0.25, beatsPerBar: 4, barOffset: 0 }, 0); metro.setTempo(tempo);
  metro.setOn(true);
  const send = (m) => proc._onMsg(m);
  send({ type: "play" }); player.playing = true; metro.resync();
  const total = Math.ceil(70 * SR / 128), out = new Float32Array(total * 128), o = [[new Float32Array(128), new Float32Array(128)]];
  let lastTickQ = -999, pendingEvents = [...events].sort((a, b) => a.at - b.at);
  for (let q = 0; q < total; q++) {
    nowQ = q; globalThis.currentTime = (q * 128) / SR;
    while (pendingEvents.length && pendingEvents[0].at * SR / 128 <= q) {
      const e = pendingEvents.shift();
      if (e.tempo != null) { send({ type: "params", tempo: e.tempo }); metro.setTempo(e.tempo); }
      if (e.pitch != null) send({ type: "params", pitchSemitones: e.pitch });
      if (e.seek != null) { send({ type: "seek", pos: Math.round(e.seek * SR), jump: ++jump }); metro.resync(e.seek); }
      if (e.pause) { send({ type: "pause" }); player.playing = false; metro._run(); }
      if (e.play) { send({ type: "play" }); player.playing = true; metro.resync(); }
      if (e.loop) { send({ type: "loop", a: e.loop[0] * SR, b: e.loop[1] * SR }); metro.setLoop(e.loop[0], e.loop[1]); }
    }
    for (let i = 0; i < queue.length;) { if (queue[i].q <= q) { const x = queue.splice(i, 1)[0]; x.f(); } else i++; }
    o[0][0].fill(0); o[0][1].fill(0); msgs.length = 0;
    proc.process([], o);
    out.set(o[0][0], q * 128);
    if (msgs.some((m) => m.type === "ended")) { player.playing = false; metro._run(); }
    for (const m of msgs) if (m.type === "progress") {
      if (m.jump != null && m.jump !== jump) continue;            // player drops stale progress
      metro.progress(m.srcPosIn / SR, m.at, m.rate != null ? { rate: m.rate, next: m.next || [], pos: m.heard != null ? m.heard / SR : null } : null);
    }
    if (q - lastTickQ >= Math.round(0.04 * SR / 128)) { lastTickQ = q; if (metro.timer) metro._tick(); }
  }
  // output onsets (wall time)
  const onsets = []; let i = 0;
  while (i < out.length) {
    if (Math.abs(out[i]) > 0.1) { let pk = 0; for (let j = i; j < Math.min(out.length, i + SR * 0.01); j++) pk = Math.max(pk, Math.abs(out[j])); let k = Math.max(0, i - SR * 0.01); while (k < i && Math.abs(out[k]) < 0.25 * pk) k++; onsets.push(k / SR); i = k + Math.round(SR * 0.12); }
    else i++;
  }
  // not counted: clicks scheduled after the recording ends (no sound to compare); the beat in the last few ms of the old position still sounding at the moment of a jump (cancelling it on the jump is right)
  const endT = out.length / SR - 0.1, jumps = events.filter((e) => e.seek != null || e.pause).map((e) => e.at);
  const live = clicks.filter((c) => !c.c.g.dead && c.when < endT).map((c) => c.when).sort((a, b) => a - b);
  const errs = [], dup = [], stray = [];
  for (let k = 0; k < live.length; k++) {
    if (k && live[k] - live[k - 1] < 0.1) dup.push(+live[k].toFixed(3));
    const on = onsets.reduce((a, c) => (Math.abs(c - live[k]) < Math.abs(a - live[k]) ? c : a), Infinity);
    const e = (live[k] - on) * 1000;
    if (Math.abs(e) > 10 && Math.abs(e) <= 60 && process.argv.includes("-v")) console.log("   big err", live[k].toFixed(3), e.toFixed(1));
    if (Math.abs(e) > 60) stray.push({ at: +live[k].toFixed(3), e: Math.round(e) }); else errs.push({ t: live[k], e });
  }
  // onsets with no click (missed beats) while playing
  const missed = onsets.filter((on) => on < endT && !jumps.some((j) => on >= j && on < j + 0.04) && !live.some((w) => Math.abs(w - on) < 0.06)).map((x) => +x.toFixed(2));
  const es = errs.map((x) => x.e), max = Math.max(...es.map(Math.abs)), mean = es.reduce((a, b) => a + b, 0) / es.length;
  console.log(`${label.padEnd(34)} clicks ${String(live.length).padStart(3)}  err mean ${mean.toFixed(1)} ms  max ${max.toFixed(1)} ms  doubles ${dup.length}  stray ${stray.length}  missed ${missed.length}`);
  if (process.argv.includes("-v")) console.log("   stray", JSON.stringify(stray.slice(0, 8)), "missed", JSON.stringify(missed.slice(0, 12)), "dup", JSON.stringify(dup.slice(0, 8)));
  return { errs, stray, missed, dup };
}
let bad = 0;
const check = (r, maxErr) => { const max = Math.max(...r.errs.map((x) => Math.abs(x.e))); if (!(max <= maxErr) || r.dup.length || r.stray.length || r.missed.length) { bad++; console.log("   ^ FAIL (max err > " + maxErr + " ms, or doubled / stray / missed beats)"); } };
const drag = (from, to, at, steps = 40, every = 0.01) => Array.from({ length: steps }, (_, i) => ({ at: at + i * every, tempo: +(from + ((to - from) * (i + 1)) / steps).toFixed(4) }));
check(run([], { label: "constant 1.0" }), 5);
check(run([], { tempo: 1.3, label: "constant 1.3" }), 5);
check(run([{ at: 8, tempo: 1.3 }], { label: "step 1.0→1.3" }), 5);
check(run(drag(1, 1.4, 8), { label: "knob drag 1.0→1.4 in 0.4 s" }), 5);
check(run([...drag(1, 1.4, 8), { at: 14, tempo: 0.8 }], { label: "drag up, then jump to 0.8" }), 5);
check(run([{ at: 8, pitch: 7 }, { at: 12, pitch: -5 }], { label: "pitch +7 then −5" }), 20);       // a 12-semitone jump at once: the engine's own latency changes, and that beat is a dozen or so ms off
check(run([{ at: 8, seek: 3 }, { at: 12, seek: 20 }], { label: "seek back / forward" }), 5);
check(run([{ at: 8, pause: true }, { at: 9.5, play: true }], { label: "pause 1.5 s, resume" }), 5);
// 20 seeks in a row with slower messages between threads: if the one or two batches the render thread sent before the reset and that arrive after it were accepted, the playhead would be off by one feed block (~85 ms) from then on,
// with the metronome early all the time, and the beat just before the jump target would sound as well. This checks that it does not
{ let sd = 5; const rr = () => ((sd = (sd * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (const delay of [4, 8]) {
    const ev = []; for (let k = 0; k < 20; k++) ev.push({ at: 3 + k * 2.4 + rr() * 0.5, seek: +(1 + rr() * 50).toFixed(3) });
    check(run(ev, { label: `20 seeks, msg delay ${delay} quanta`, delay }), 5);
  } }
// A–B loops whose length is not a whole number of beats (beats are 0.5 s apart): after each wrap the clicks are the song's own beats from the in point on, so the
// spacing across the seam differs from a beat. Between the moment the wrap is heard and the position report that shows it, the metronome's timeline runs straight on past b;
// whatever it schedules then must already be "the beats after a", or the beat due about 0.2 s after the seam is lost and one from beyond the out point clicks instead.
// The in points put that beat at different distances after the seam; the last loop is shorter than one beat
for (const [a, beatsLong] of [[10.03, 2.3], [10.07, 2.3], [10.1, 3.7], [20.12, 1.3], [10.1, 0.7]]) {
  const b = +(a + beatsLong * 0.5).toFixed(3);
  check(run([{ at: 4, loop: [a, b] }], { label: `loop ${a}–${b} (${beatsLong} beats)` }), 5);
}
check(run([{ at: 4, loop: [10.03, 11.18] }], { tempo: 1.3, label: "loop of 2.3 beats at ×1.3" }), 5);
console.log(bad ? `\nsome failed (${bad} cases)` : "\nall passed");
if (bad) process.exitCode = 1;
