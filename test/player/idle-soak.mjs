// idle-soak.mjs — whether leaving it open untouched (in the foreground) for a long time keeps using more memory. Unlike soak.mjs, which presses things at random, this spends a while in each of several "left alone" states.
//
//   node test/player/idle-soak.mjs                5 minutes per state
//   IDLE_MIN=20 node test/player/idle-soak.mjs    20 minutes per state        ONLY=playing,detail   only these states
//
// Muted, no downloads, no real separation models; songs are synthesised (6 songs, 9–40 s, looping the list, so songs keep changing).
// States: playing on (list loop) · paused and untouched · playing with the detail view open (the waveform canvas keeps drawing) · playing with the settings panel open · playing with tempo and pitch changed (engine fully on) · playing with the list expanded
// Measured every 20 s (after letting the browser collect first): JS heap, buffers (decoded audio), DOM nodes, event listeners, the renderer process's actual memory (from the system).
// At the end of each state it prints each item's growth rate over the second half (per hour). Steady growth is a leak; the rise in the first minute or two is caches filling and does not count.
import { start, sleep, openPlayer } from "./e2e/harness.mjs";
import { SIX_SONGS as SONGS } from "./e2e/util.mjs";
import { execFileSync } from "node:child_process";

const MIN = Number(process.env.IDLE_MIN) || 5, ONLY = (process.env.ONLY || "").split(",").filter(Boolean);
const env = await start({ headless: process.env.E2E_HEADED !== "1" });
const page = await env.newPage();
await page.cdp.send("Performance.enable");
async function open() {
  await openPlayer(page, { timeout: 15000 });
  await page.eval(async (songs) => { await T.load(songs); await T.analyzed(40000); }, SONGS);
}
const playing = () => page.eval(() => window.__player.player.playing);
const play = async () => { await page.eval(async () => { const L = window.__player; if (!L.current) await L.playTrack(L.lib.tracks[0]); else if (!L.player.playing) document.querySelector("#play").click(); await T.sleep(400); }); };
const pause = async () => { if (await playing()) await page.eval(() => document.querySelector("#play").click()); };
const key = (k) => page.key(k);
const STATES = [
  ["playing", async () => { await play(); }, async () => {}],
  ["paused", async () => { await play(); await sleep(1500); await pause(); }, async () => {}],
  ["detail", async () => { await play(); await key("d"); }, async () => { await key("d"); }],
  ["settings", async () => { await play(); await key(","); }, async () => { await key("Escape"); }],
  ["tempo+pitch", async () => { await play(); await page.eval(() => { const L = window.__player; L.settings.formantOn = true; }); for (let i = 0; i < 12; i++) await key("="); for (let i = 0; i < 3; i++) await key("]"); },
    async () => { await key("0"); }],
  ["list", async () => { await play(); await key("l"); }, async () => { await key("l"); }],
].filter((s) => !ONLY.length || ONLY.includes(s[0]));
async function sample(t0) {
  await page.cdp.send("HeapProfiler.collectGarbage");
  const m = Object.fromEntries((await page.cdp.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value])), h = await page.cdp.send("Runtime.getHeapUsage");
  let rss = 0;
  try { const out = execFileSync("ps", ["-axo", "pid,rss,command"]).toString().split("\n").filter((l) => /--type=renderer/.test(l) && l.includes(env.profile)); rss = Math.max(0, ...out.map((l) => Number(l.trim().split(/\s+/)[1]) / 1024)); } catch { /* cannot be measured */ }
  const st = await page.eval(() => { const L = window.__player; return { title: L.current ? L.current.title : "", playing: L.player.playing, pos: L.player.position }; });
  return { min: (Date.now() - t0) / 60000, heap: m.JSHeapUsedSize / 1048576, buffers: (h.backingStorageSize || 0) / 1048576, nodes: m.Nodes, listeners: m.JSEventListeners, docs: m.Documents, rss, ...st };
}
/** growth rate over the second half (per hour): least-squares slope */
function slope(samples, k) {
  const s = samples.slice(Math.floor(samples.length / 2)); if (s.length < 3) return 0;
  const mx = s.reduce((a, x) => a + x.min, 0) / s.length, my = s.reduce((a, x) => a + x[k], 0) / s.length;
  let a = 0, b = 0; for (const x of s) { a += (x.min - mx) * (x[k] - my); b += (x.min - mx) ** 2; }
  return b ? (a / b) * 60 : 0;
}
await open();
const summary = [];
for (const [name, enter, leave] of STATES) {
  await enter(); await sleep(1500);
  const t0 = Date.now(), samples = [];
  console.log(`\n[${name}] ${MIN} minutes\n    min  heapMB    bufMB  nodes  lstnr  procMB  state`);
  while (Date.now() - t0 < MIN * 60000) {
    const s = await sample(t0); samples.push(s);
    console.log(`  ${s.min.toFixed(1).padStart(5)}  ${s.heap.toFixed(1).padStart(6)}  ${s.buffers.toFixed(1).padStart(7)}  ${String(s.nodes).padStart(5)}  ${String(s.listeners).padStart(5)}  ${s.rss.toFixed(0).padStart(6)}  ${s.playing ? "play" : "stop"} ${s.title} ${s.pos.toFixed(0)}s`);
    await sleep(20000);
  }
  const g = { heap: slope(samples, "heap"), buffers: slope(samples, "buffers"), nodes: slope(samples, "nodes"), listeners: slope(samples, "listeners"), rss: slope(samples, "rss") };
  summary.push([name, g]);
  console.log(`  second half, per hour: JS heap ${g.heap.toFixed(1)} MB, buffers ${g.buffers.toFixed(1)} MB, nodes ${g.nodes.toFixed(0)}, listeners ${g.listeners.toFixed(0)}, process ${g.rss.toFixed(0)} MB`);
  await leave(); await sleep(1200);
}
console.log("\nsummary (growth per hour over the second half):");
for (const [n, g] of summary) console.log(`  ${n.padEnd(12)} JS heap ${g.heap.toFixed(1).padStart(7)} MB  buffers ${g.buffers.toFixed(1).padStart(7)} MB  nodes ${g.nodes.toFixed(0).padStart(6)}  listeners ${g.listeners.toFixed(0).padStart(5)}  process ${g.rss.toFixed(0).padStart(6)} MB`);
if (page.errors.length) console.log("page errors:", [...new Set(page.errors)].slice(0, 5));
await env.stop();
