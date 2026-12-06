// util.mjs — small actions shared by the tests (each "does one thing to / asks one thing of the page")
import assert from "node:assert/strict";
export { assert };

/** leave a test that cannot run on this machine (something it needs is not installed): run.mjs lists it as skipped, with this reason, instead of passed */
export function skip(reason) { const e = new Error(reason); e.code = "E2E_SKIP"; throw e; }
/** the three test songs used most: different BPMs and lengths */
export const SONGS = [{ name: "a120.wav", bpm: 120, sec: 20 }, { name: "b100.wav", bpm: 100, sec: 20, tone: 330 }, { name: "c140.wav", bpm: 140, sec: 16, tone: 180 }];

/** six songs from 7 to 40 s: the list the long-running tools (soak.mjs, idle-soak.mjs) keep playing through */
export const SIX_SONGS = [{ name: "k1.wav", bpm: 120, sec: 9 }, { name: "k2.wav", bpm: 100, sec: 14, tone: 330 }, { name: "k3.wav", bpm: 140, sec: 11, tone: 180 },
  { name: "k4.wav", bpm: 90, sec: 25, tone: 260 }, { name: "k5.wav", bpm: 128, sec: 40, tone: 440 }, { name: "k6.wav", bpm: 174, sec: 7, tone: 150 }];

/** open the player and load the test songs (the three above by default), waiting for the list. analyze = wait until all BPMs are measured */
export async function boot({ page, open }, { songs = SONGS, query = "", analyze = false, lang = "zh" } = {}) {
  await open(query, { lang });
  await page.eval((s) => T.load(s), songs);
  if (analyze) {
    await page.eval(() => T.analyzed());
    // after analysis the list header ("Analysing… 3/3") collapses by itself a moment later and the rows move up: wait for that, so a row does not slip out from under a press
    await page.waitFor(() => !document.querySelector("#listHead").classList.contains("shown"), { what: "list header collapsed", timeout: 8000 });
    await page.eval(() => T.sleep(450));
  }
}
/** the selector of this song's row in the list (marks it first, then returns; call again after the list redraws) */
export async function row(page, title) {
  const ok = await page.eval((title) => {
    for (const el of document.querySelectorAll("[data-e2e-row]")) el.removeAttribute("data-e2e-row");
    const el = [...document.querySelectorAll("#list .track")].find((r) => r.querySelector(".t-title") && r.querySelector(".t-title").textContent === title);
    if (el) el.setAttribute("data-e2e-row", "1");
    return !!el;
  }, title);
  assert.ok(ok, `no row "${title}" in the list`);
  return "[data-e2e-row]";
}
export async function clickRow(page, title) { await page.click(await row(page, title)); }
/** the current playback state */
export const state = (page) => page.eval(() => {
  const L = window.__player, p = L.player;
  return { title: L.current ? L.current.title : null, playing: !!p.playing, pos: p.position || 0, dur: p.duration || 0, shown: document.querySelector("#titleText").textContent,
    time: document.querySelector("#time").textContent, status: document.querySelector("#status").textContent, playLabel: document.querySelector("#play").getAttribute("aria-label"),
    paused: document.body.classList.contains("paused"), tempo: p.params.tempo, pitch: p.params.pitchSemitones };
});
/** tap a song in the list and wait until it really plays (the position starts moving) */
export async function play(page, title) {
  await clickRow(page, title);
  await page.waitFor((t) => { const L = window.__player; return L.current && L.current.title === t && L.player.playing && L.player.position > 0.15; }, { args: [title], what: `"${title}" playing`, timeout: 15000 });
}
/** measure how fast it actually plays: seconds moved in the song during this time ÷ seconds elapsed (original tempo = 1, double = 2) */
export async function speed(page, ms = 1500) {
  return page.eval(async (ms) => {
    const p = window.__player.player, a = p.position, t0 = performance.now();
    await T.sleep(ms);
    return (p.position - a) / ((performance.now() - t0) / 1000);
  }, ms);
}
/** song titles in the list from top to bottom */
export const titles = (page) => page.eval(() => [...document.querySelectorAll("#list .track .t-title")].map((e) => e.textContent));
/** wait for a condition in the page */
export const until = (page, fn, what, timeout = 8000, ...args) => page.waitFor(fn, { what, timeout, args });
/** two numbers roughly equal */
export function near(a, b, tol, msg) { assert.ok(Number.isFinite(a) && Math.abs(a - b) <= tol, `${msg || "value"}: wanted ${b} (±${tol}), got ${a}`); }
/** the stored settings (the copy in localStorage) */
export const stored = (page, key = "prostretch-settings") => page.eval((k) => JSON.parse(localStorage.getItem(k) || "null"), key);
/** wait for this element to settle: its position unchanged for ms in a row (half a second after a song change the list scrolls itself to the playing row; pressing then would count as "the finger slid away") */
export const settled = (page, sel, ms = 450) => page.eval(async (sel, ms) => {
  let last = null, since = performance.now(); const t0 = since;
  while (performance.now() - t0 < 4000) {
    const el = document.querySelector(sel), b = el ? el.getBoundingClientRect() : null, k = b ? `${Math.round(b.left)},${Math.round(b.top)},${Math.round(b.width)},${Math.round(b.height)}` : "";
    if (k !== last) { last = k; since = performance.now(); } else if (performance.now() - since >= ms) return true;
    await T.sleep(30);
  }
  return false;
}, sel, ms);
