// tour.js — runs inside the iOS app (a test build only, see run.mjs): steps through every screen, checks each one for layout problems
// (layoutIssues() of ../layout-audit.js, the function the screen-size audit calls) and asks the host to take a screenshot before moving on.
// The host is run.mjs on the Mac, reached at 127.0.0.1 (the simulator shares the Mac's network). Without the host answering, the tour does nothing.
// Muted; songs are synthesised; separation is the stand-in of ?fakesep=1 (a progress bar, no model runs).
import * as T from "../e2e/in-page.js";
import { SONGS, addStandInModel, layoutIssues } from "../layout-audit.js";

const HOST = "http://127.0.0.1:8765";
const PHASE_KEY = "ios-tour-phase";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** send to the host and return its answer; { unreachable: true } when it does not answer after three tries */
const post = async (path, body = {}) => {
  for (let i = 0; i < 3; i++) {
    try { const r = await fetch(HOST + path, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(body) }); return await r.json(); } catch { await sleep(500); }
  }
  return { unreachable: true };
};
const $ = (s) => document.querySelector(s);
const click = (s) => { const el = typeof s === "string" ? $(s) : s; if (el) el.click(); return !!el; };
const menuBtn = () => ($("#sideMenu") && $("#sideMenu").offsetParent ? $("#sideMenu") : $("#menuBtn"));
const escape = async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await sleep(600); };
const key = async (k) => { document.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); await sleep(900); };

/** settle, check, and have the host take the screenshot */
async function shot(state, wait = 1100) {
  await sleep(wait);
  const r = document.documentElement;
  await post("/shot", { state, issues: layoutIssues(), w: innerWidth, h: innerHeight, safe: ["t", "b", "l", "r"].map((k) => getComputedStyle(r).getPropertyValue(`--native-${k}`).trim() || "-"), screenR: getComputedStyle(r).getPropertyValue("--screen-r").trim(), errors: errors.splice(0) });
}

const errors = [];
addEventListener("error", (e) => errors.push(String(e.message || e)));
addEventListener("unhandledrejection", (e) => errors.push(String(e.reason && e.reason.message || e.reason)));

/** every screen, in order (full = also the settings sub-pages and the separation flow) */
async function screens(tag, full) {
  const L = window.__player;
  await shot(`${tag} main`);
  click("#listBtn"); await shot(`${tag} list expanded`);
  if (full) { click("#sortBtn"); await shot(`${tag} sort menu`); await escape(); }
  click("#listBtn"); await sleep(800);
  await key("d"); await shot(`${tag} detail view`); await key("d");
  click(menuBtn()); await shot(`${tag} settings`);
  if (full) {
    const main = $(".quick-settings .page.main, #pages .page.main"); if (main) main.scrollTop = 99999; await shot(`${tag} settings bottom`);
    for (const p of ["pitch", "metro", "eq", "comp", "models", "keys", "log", "licenses"]) {
      if (!click(`[data-go="${p}"].nav-main`)) continue;
      await shot(`${tag} settings · ${p}`);
      click(`.page.sub[data-name="${p}"] .nav-back`); await sleep(600);
    }
  }
  await escape(); if ($("#quick") && $("#quick").classList.contains("open")) { click(menuBtn()); await sleep(600); }
  const row = $("#list .track.current") || $("#list .track"); row.scrollIntoView({ block: "center" }); await sleep(300); row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: row.getBoundingClientRect().top + 10 }));
  await shot(`${tag} song menu`);
  click("#rmExport"); await shot(`${tag} export panel`, 1600); await escape(); await sleep(500);
  await L.stemPanel.open(L.lib.tracks[2]); await shot(`${tag} separation setup`, 1600);
  if (full) { click("#stGo"); await shot(`${tag} separation running`, 1200); await sleep(8500); await shot(`${tag} separation result`); }
  click("#stClose") || (await escape()); await sleep(900);
}

async function run() {
  await T.until(() => window.__player && window.__player.lib, 20000, "player");
  const L = window.__player; L.mute(true); window.__playerNoDownload = true;
  globalThis.__playerFakeSep = true;        // read when the separation is started: the sheet shows its progress and result screens without a model running
  const stored = localStorage.getItem(PHASE_KEY) || "start";
  const hello = await post("/hello", { phase: stored, w: innerWidth, h: innerHeight, ua: navigator.userAgent });
  if (hello.stop || hello.unreachable) return;      // no host, or a host that is not running a tour: leave the app as it is
  const phase = hello.phase || stored;      // the host may ask for one pass only (ONLY=rotate)
  if (phase === "start") {
    await sleep(2500); await shot("first launch · no songs");
    localStorage.setItem(PHASE_KEY, "zh"); localStorage.setItem("prostretch-settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("prostretch-settings") || "{}"), lang: "zh" }));
    location.reload(); return;
  }
  await T.load(SONGS);
  await T.analyzed(60000);
  await addStandInModel(L);
  await L.playTrack(L.lib.tracks[2]); await sleep(800); if (L.player.playing) click("#play");
  await sleep(1000);
  if (phase === "zh") {
    await screens("zh light", true);
    await post("/appearance", { mode: "dark" }); await sleep(1500);
    await screens("zh dark", false);
    await post("/appearance", { mode: "light" }); await sleep(800);
    localStorage.setItem(PHASE_KEY, "en"); localStorage.setItem("prostretch-settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("prostretch-settings") || "{}"), lang: "en" }));
    location.reload(); return;
  }
  if (phase === "en") {
    await screens("en light", false);
    await rotated("en");
    localStorage.setItem(PHASE_KEY, "done");
    await post("/done", {});
  }
  if (phase === "rotate") {
    await shot("upright · main");
    await rotated("rotate");
    await post("/done", {});
  }
}

/** asks the host to turn the device, goes through the screens turned, then asks to turn it back. A screen that never turns is recorded as such, with one screenshot, and its turned screens are left out */
async function rotated(tag) {
  const portrait = innerHeight > innerWidth, r = await post("/rotate", {});
  if (r.skip) return;
  const turned = (want) => T.until(() => (innerHeight > innerWidth) === want, 120000, "rotation").then(() => true, () => false);
  if (!(await turned(!portrait))) { await shot(`${tag} not rotated (the screen did not turn in two minutes) · main`); return; }
  await sleep(1200);
  await screens(`${tag} rotated`, false);
  await post("/rotate", { back: true });
  const back = await turned(portrait);
  await shot(back ? `${tag} rotated back · main` : `${tag} not rotated back (the screen did not turn in two minutes) · main`, 1500);
}
run().catch((e) => post("/fail", { error: String(e && e.stack || e) }));
