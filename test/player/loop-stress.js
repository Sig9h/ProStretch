// loop-stress.js — stress test for loops (runs in a real browser, not part of npm test).
//
// How to run: open player/index.html?mute=1 (muted!), load a song, tap so it plays, then paste this whole file into the console:
//   await LoopStress.install();            // install; LoopStress.paged([20, 120]) switches to a "paged source" (the path every song takes in the app; the numbers = how many ms late each page arrives)
//   LoopStress.seed();                     // store a batch of loop points (very short, whole beats, tens of seconds, the song's start / end, adjacent, overlapping, across pages)
//   await LoopStress.random(60);           // 60 rounds of random tapping (1–6 actions per round, 0–400 ms apart), checking after each round that the loop really wraps
//   await LoopStress.bursts(8);            // 200 actions in one go (no gaps), then check
//   LoopStress.report()                    // { checks, wraps, fails: [...] }
//
// What counts as "the loop was ignored": with the loop on and the song playing, in the period starting 0.9 s later, the "heard position" reported by the playback thread passes the out point by more than 0.06 s,
// or the "feed head" is past the out point, or it never wraps in the time it should. Very short loops (< 0.15 s) cannot be sampled wrapping, so only the position within the range is checked.
// The detection itself was verified: bypassing the main thread to make the engine jump 300 s past the out point (simulating a broken loop) reports "past B".
globalThis.LoopStress = (() => {
  const app = () => window.__player, L = () => app().loop, P = () => app().player;
  const T = { fails: [], checks: 0, wraps: 0, hist: [], last: null, rec: null, pageDelay: [20, 120] };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rnd = (a, b) => a + Math.random() * (b - a), pick = (xs) => xs[Math.floor(Math.random() * xs.length)];
  const tempo = () => L().speedKnob.value || 1;
  const ops = {
    use: () => { const n = L().state.saved.length; if (!n) return "use-"; const i = Math.floor(Math.random() * n); L().use(i); return "use" + i; },
    toggle: () => { L().toggle(); return "toggle"; },
    half: () => { L().scale(0.5); return "half"; }, dbl: () => { L().scale(2); return "dbl"; },
    setA: () => { L().setA(false); return "setA"; }, setB: () => { L().setB(false); return "setB"; },
    seekIn: () => { const s = L().state; if (s.a == null || s.b == null) return "seekIn-"; const t = rnd(s.a, s.b); L().seekTo(t); return "seekIn@" + t.toFixed(2); },
    seekNearB: () => { const s = L().state; if (s.a == null || s.b == null) return "seekNearB-"; const t = Math.max(s.a, s.b - rnd(0.3, 1.5)); L().seekTo(t); return "seekNearB@" + t.toFixed(2); },
    seekBefore: () => { const s = L().state; if (s.a == null) return "seekBefore-"; const t = Math.max(0, s.a - rnd(0.1, 20)); L().seekTo(t); return "seekBefore@" + t.toFixed(2); },
    seekAfter: () => { const s = L().state; if (s.b == null) return "seekAfter-"; const t = Math.min(P().duration - 1, s.b + rnd(0.01, 30)); L().seekTo(t); return "seekAfter@" + t.toFixed(2); },
    seekRand: () => { const t = rnd(0, P().duration - 1); L().seekTo(t); return "seek@" + t.toFixed(2); },
    pause: () => { L().togglePlay(); return "playpause"; },
    speed: () => { const v = pick([0.25, 0.5, 0.75, 1, 1, 1.25, 1.5, 2, 3, 4]); L().speedKnob.set(v); return "speed" + v; },
  };
  const ALL = { use: 8, toggle: 2, seekIn: 1, seekNearB: 4, seekBefore: 1, seekAfter: 1, seekRand: 1, half: 1, dbl: 1, setA: 1, setB: 1, pause: 2, speed: 2 };
  async function check(label) {
    if (!P().playing) { L().togglePlay(); T.hist.push("resume"); await sleep(50); }
    if (!L().state.on && Math.random() < 0.7) { const n = L().state.saved.length; if (n) { const i = Math.floor(Math.random() * n); L().use(i); T.hist.push("force-use" + i); } }
    const s = L().state;
    if (!s.on) return "off";
    const len = s.b - s.a, real = len / tempo();
    await sleep(900);                                                  // the fade-out of a jump, buffering
    const s2 = L().state; if (!s2.on || s2.a !== s.a || s2.b !== s.b) return "changed";
    T.rec = [];
    await sleep(Math.min(6000, Math.max(1200, real * 1400 + 600)));
    const rec = T.rec; T.rec = null; T.checks++;
    let bad = null, wraps = 0, moved = 0;
    const approaching = rec.length && rec[0].heard < s.a - 0.05;      // jumped before the in point: on its way into the loop, does not count
    for (let i = 0; i < rec.length; i++) {
      if (rec[i].heard > s.b + 0.06) bad = bad || { why: "past B", h: rec[i].heard };
      if (rec[i].src > s.b + 0.001) bad = bad || { why: "feed past B", src: rec[i].src };
      if (i && (rec[i].heard < rec[i - 1].heard - Math.min(0.02, len / 2) || rec[i].src < rec[i - 1].src - 1e-6)) { wraps++; if (rec[i].heard < s.a - 0.25) bad = bad || { why: "wrapped to before A", h: rec[i].heard }; }
      if (i) moved += Math.abs(rec[i].heard - rec[i - 1].heard) + Math.abs(rec[i].src - rec[i - 1].src);
    }
    if (!bad && rec.length < 3) bad = { why: "no progress messages", n: rec.length };
    if (!bad && moved < 0.01) bad = { why: "stalled" };
    if (!bad && !approaching && len >= 0.15 && real * 1.4 + 0.6 <= 6 && !wraps) bad = { why: "never wrapped", first: rec[0].heard, last: rec[rec.length - 1].heard };
    T.wraps += wraps;
    if (bad) T.fails.push({ label, bad, loop: { a: s.a, b: s.b }, tempo: tempo(), hist: T.hist.slice(-12) });
    return bad ? "FAIL" : "ok";
  }
  const act = (name) => { let d; try { d = ops[name](); } catch (e) { d = "THROW " + e.message; T.fails.push({ throw: e.message, hist: T.hist.slice(-12) }); } T.hist.push(d); if (T.hist.length > 400) T.hist.splice(0, 200); };
  return {
    T, ops, check,
    async install() {
      const sr = P().sampleRate;
      P().node.port.addEventListener("message", (e) => { const d = e.data; if (d && d.type === "progress") { T.last = { heard: d.heard / sr, src: d.srcPos / sr }; if (T.rec) T.rec.push(T.last); } });
      app().mute(true);
    },
    /** switch to a paged source (the same song, decoded data cut into pages, each arriving delay[0]–delay[1] ms late). Stored loop points are kept */
    async paged(delay = [20, 120]) {
      T.pageDelay = delay;
      const saved = L().state.saved.slice();
      L().clear(false); if (P().playing) L().togglePlay(); await sleep(300);
      const ch = await P().decode(app().current.file), PAGE = 1 << 19, length = ch[0].length;
      P().loadPaged({ length, getPage: (i) => new Promise((res) => setTimeout(() => res(ch.map((c) => c.subarray(i * PAGE, Math.min(length, (i + 1) * PAGE)))), rnd(T.pageDelay[0], T.pageDelay[1]))) }, PAGE);
      await sleep(500); L().put(saved); L().togglePlay(); await sleep(1500);
    },
    seed() {
      const d = P().duration, pb = (1 << 19) / P().sampleRate;
      L().put([{ a: 0, b: 0.43 }, { a: 1.84, b: 2.27 }, { a: 1.84, b: 3.56 }, { a: 2.27, b: 2.7 }, { a: 3, b: 3.05 }, { a: 5, b: 5.021 }, { a: 8, b: 30 }, { a: 10, b: 13.43 }, { a: 12, b: 14 },
        { a: 10.8, b: 11 }, { a: pb, b: 11.3 }, { a: 10.5, b: pb }, { a: 60, b: 60.2 }, { a: 100, b: 130 }, { a: 200, b: 260 }, { a: pb * 20 - 0.05, b: pb * 20 + 0.05 }, { a: d - 1.2, b: d }, { a: d - 0.3, b: d - 0.1 }]);
    },
    async random(rounds, weights = ALL) {
      const names = []; for (const k in weights) for (let i = 0; i < weights[k]; i++) names.push(k);
      for (let r = 0; r < rounds; r++) { const k = 1 + Math.floor(Math.random() * 6); for (let i = 0; i < k; i++) { act(pick(names)); await sleep(pick([0, 0, 5, 20, 60, 150, 400])); } await check("r" + r); }
    },
    async bursts(reps, n = 200) {
      const names = Object.keys(ops);
      for (let r = 0; r < reps; r++) { for (let i = 0; i < n; i++) act(pick(names)); await check("burst" + r); }
    },
    report: () => ({ checks: T.checks, wraps: T.wraps, fails: T.fails }),
  };
})();
