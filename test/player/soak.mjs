// soak.mjs — ProStretch's stability stress test: presses things at random in a real browser for a long time, to see whether it errors, gets stuck, or keeps using more memory.
//
//   node test/player/soak.mjs                 run for 5 minutes
//   SOAK_MIN=30 node test/player/soak.mjs     run for 30 minutes
//   SOAK_SEED=1234 node test/player/soak.mjs  use this seed (the same seed = the same sequence of actions; use it to reproduce a problem)
//   E2E_HEADED=1                            watch with a visible window
//
// Muted, no downloads, no real separation models (?mute=1&fakesep=1); songs are synthesised.
// Random actions: tapping songs in the list, play / pause, previous / next (including frantic repeated taps), jumping near the end, keyboard shortcuts (tempo, pitch, sync, play order,
// detail view, settings panel), long-pressing a song and closing the menu, occasionally reloading the whole page.
// After every action it checks:
//   · the page is alive with no uncaught errors
//   · the UI matches the player (the title shown = the song playing; looking paused = really not playing)
//   · if it claims to be playing, the position really moves (or it changed to the next song); no "looks like playing but stuck"
// Every so often it measures memory (after letting the browser collect first): JS heap, buffers (decoded audio), DOM nodes in the page, event listeners. Their trends over time are printed at the end.
import { start, sleep, openPlayer } from "./e2e/harness.mjs";
import { SIX_SONGS as SONGS } from "./e2e/util.mjs";

const MINUTES = Number(process.env.SOAK_MIN) || 5;
let seed = Number(process.env.SOAK_SEED) || (Date.now() % 1000000);
const SEED0 = seed;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = (a) => a[Math.floor(rnd() * a.length)];

const env = await start({ headless: process.env.E2E_HEADED !== "1" });
const page = await env.newPage();
const history = [], problems = [], samples = [];
let reloads = 0, actions = 0;

async function open() {
  await openPlayer(page, { timeout: 15000 });
  await page.eval((songs) => T.load(songs), SONGS);
}
const rows = () => page.eval(() => [...document.querySelectorAll("#list .track")].map((r) => { const b = r.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2, ok: b.top > 60 && b.bottom < innerHeight - 220 }; }).filter((r) => r.ok));
const tap = async (sel) => { try { await page.click(sel); } catch { /* not visible right now (covered by a panel, on another page): counts as not tapped */ } };

const ACTIONS = [
  [14, "tap a song", async () => { const r = await rows(); if (r.length) await page.click(pick(r)); }],
  [10, "play / pause", () => tap("#play")],
  [8, "next", () => tap("#next")],
  [5, "previous", () => tap("#prev")],
  [4, "tap next repeatedly", async () => { const n = 3 + Math.floor(rnd() * 8); for (let i = 0; i < n; i++) { await tap("#next"); await sleep(Math.floor(rnd() * 60)); } }],
  [3, "tap play repeatedly", async () => { const n = 2 + Math.floor(rnd() * 6); for (let i = 0; i < n; i++) { await page.key("Space"); await sleep(Math.floor(rnd() * 80)); } }],
  [6, "jump near the end", () => page.eval((back) => { const L = window.__player; if (L.player.length) L.loop.seekTo(Math.max(0, L.player.duration - back)); }, 0.3 + rnd() * 2)],
  [6, "jump anywhere", () => page.eval((f) => { const L = window.__player; if (L.player.length) L.loop.seekTo(L.player.duration * f); }, rnd())],
  [4, "keyboard ±5 s", () => page.key(pick(["ArrowRight", "ArrowLeft"]))],
  [5, "tempo", () => page.key(pick(["-", "=", "=", "-", "0"]))],
  [5, "pitch", () => page.key(pick(["[", "]", "]", "["]))],
  [3, "sync switch", () => page.key("s")],
  [3, "target BPM", () => page.key(pick(["ArrowUp", "ArrowDown"]))],
  [3, "play order", () => page.key("m")],
  [3, "detail view", () => page.key("d")],
  [3, "settings panel", () => page.key(",")],
  [3, "list / player", () => page.key("l")],
  [3, "long-press a song, then close", async () => { const r = await rows(); if (!r.length) return; await page.longPress(pick(r), 650); await sleep(250); await page.key("Escape"); }],
  [4, "Escape", () => page.key("Escape")],
  [1, "reload the page", async () => { reloads++; await open(); }],
];
const TOTAL = ACTIONS.reduce((s, a) => s + a[0], 0);
const choose = () => { let r = rnd() * TOTAL; for (const a of ACTIONS) { r -= a[0]; if (r < 0) return a; } return ACTIONS[0]; };

const snapshot = () => page.eval(() => {
  const L = window.__player, p = L.player;
  return { title: L.current ? L.current.title : null, playing: !!p.playing, pos: p.position || 0, dur: p.duration || 0, shown: document.querySelector("#titleText").textContent,
    paused: document.body.classList.contains("paused"), tempo: p.params.tempo, loading: !!document.body.classList.contains("loading"), t: performance.now() };
});
function problem(kind, detail) {
  problems.push({ kind, detail, at: actions, recent: history.slice(-8).join(" → ") });
  console.log(`  [problem] step ${actions} ${kind}: ${detail}\n         before: ${history.slice(-8).join(" → ")}\n         to reproduce: SOAK_SEED=${SEED0}`);
}
async function memory() {
  await page.cdp.send("HeapProfiler.collectGarbage");
  const m = Object.fromEntries((await page.cdp.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value]));
  const h = await page.cdp.send("Runtime.getHeapUsage");                // backingStorageSize = what ArrayBuffers take (all decoded audio is here)
  samples.push({ min: (Date.now() - t0) / 60000, heap: m.JSHeapUsedSize / 1048576, buffers: (h.backingStorageSize || 0) / 1048576, nodes: m.Nodes, listeners: m.JSEventListeners, actions });
}
/** claims to be playing: does the position really move (or did the song change, did it stop) */
async function checkAdvancing() {
  const a = await snapshot();
  if (!a.playing) return;
  await sleep(1300);
  const b = await snapshot();
  if (!b.playing || b.title !== a.title) return;
  const moved = b.pos - a.pos, want = ((b.t - a.t) / 1000) * (b.tempo || 1);
  if (moved < 0 && a.pos > a.dur - 2.5) return;                         // finished and started over (repeat one)
  if (moved < want * 0.35) {
    await sleep(2500);                                                  // one more chance: right after a song change or parameter change it may be slow
    const c = await snapshot();
    if (c.playing && c.title === b.title && c.pos - b.pos < 0.4 * (c.tempo || 1)) problem("stuck", `"${c.title}" claims to be playing, position ${a.pos.toFixed(2)} → ${b.pos.toFixed(2)} → ${c.pos.toFixed(2)} (tempo ${c.tempo})`);
  }
}

await page.cdp.send("Performance.enable");
await open();
const t0 = Date.now(), END = t0 + MINUTES * 60000;
console.log(`stress test: ${MINUTES} minutes, seed ${SEED0} (to reproduce: SOAK_SEED=${SEED0})`);
await memory();
let seenErrors = 0, nextMem = t0 + 30000, crashed = false;
while (Date.now() < END) {
  const [, name, fn] = choose();
  actions++; history.push(name);
  try {
    await fn();
    await sleep(60 + Math.floor(rnd() * rnd() * 1400));
    // does the UI match the player (wait until it settles: song changes and fade-outs take a moment)
    let s = await snapshot(), okUi = false;
    for (let i = 0; i < 40 && !okUi; i++) {
      okUi = (s.title == null || s.shown === s.title) && s.paused === !s.playing;
      if (!okUi) { await sleep(100); s = await snapshot(); }
    }
    if (!okUi) problem("UI does not match", `shows "${s.shown}", actually "${s.title}"; looks paused ${s.paused}, really playing ${s.playing}`);
    if (actions % 6 === 0) await checkAdvancing();
  } catch (err) {
    problem("page error / no response", String(err.message).split("\n")[0]);
    try { await page.eval(() => 1); } catch { crashed = true; break; }
  }
  if (page.errors.length > seenErrors) { for (const e of page.errors.slice(seenErrors)) problem("page error", e); seenErrors = page.errors.length; }
  if (Date.now() > nextMem) { nextMem += 30000; try { await memory(); } catch { /* reloading */ } }
}
if (!crashed) {
  // finishing: stop, wait a while, measure once more (was everything released that should be)
  try { await page.eval(() => { if (window.__player.player.playing) document.querySelector("#play").click(); }); await sleep(3000); await memory(); } catch { /* stop measuring */ }
}
console.log(`\n${actions} actions, ${reloads} reloads, in ${((Date.now() - t0) / 60000).toFixed(1)} minutes`);
console.log("memory (minute: JS heap MB / buffers MB / DOM nodes / event listeners):");
for (const s of samples) console.log(`  ${s.min.toFixed(1).padStart(5)}: ${s.heap.toFixed(1).padStart(6)}  ${s.buffers.toFixed(1).padStart(6)}  ${String(s.nodes).padStart(6)}  ${String(s.listeners).padStart(6)}`);
const kinds = {}; for (const p of problems) kinds[p.kind] = (kinds[p.kind] || 0) + 1;
console.log(problems.length ? `${problems.length} problems: ${Object.entries(kinds).map(([k, n]) => `${k} ×${n}`).join(", ")}${crashed ? " (the page is gone, stopped early)" : ""}\nto reproduce: SOAK_SEED=${SEED0}${MINUTES !== 5 ? ` SOAK_MIN=${MINUTES}` : ""} node test/player/soak.mjs` : "no problems found");
await env.stop();
process.exit(problems.length ? 1 : 0);
