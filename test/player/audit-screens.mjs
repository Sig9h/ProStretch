// audit-screens.mjs — opens every screen at many screen sizes, checks for things off screen / covered buttons / truncated text / page scrolling, and stitches screenshots into overviews.
//
//   node test/player/audit-screens.mjs <output folder>          22 sizes × 25 screens (about a minute and a half per size)
//   VP=se1,land LANGS=zh,en node test/player/audit-screens.mjs <output folder>   only these sizes / these languages
//
// Muted, no downloads, no real separation models; songs are synthesised. Results: report.json (what each size and screen reported) and sheet-<language>-<size>.png (overview images, for people).
// The checks themselves are in layout-audit.js (the iOS family check runs the same ones inside the app).
// Not part of npm test. What it cannot see (safe areas, real screen corner radii, foldables' system bars) must be checked in the simulator, see "Screen-size audit" in player/README.md.
// Known false positive: on very short landscape screens the detail view scrolls as a whole, and the row of small buttons not scrolled into view is reported as "covered".
import fs from "node:fs";
import { start, sleep, openPlayer } from "./e2e/harness.mjs";
const OUT = process.argv[2];
if (!OUT) { console.error("usage: node test/player/audit-screens.mjs <output folder>      (npm run audit:screens -- <output folder>)"); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });
const ONLY = process.env.VP ? process.env.VP.split(",") : null, LANGS = (process.env.LANGS || "en").split(",");
const VPS = [["se1", 320, 568], ["se", 375, 667], ["android-s", 360, 640], ["iphone", 402, 874], ["promax", 440, 956], ["duo-out", 466, 678, "side"], ["duo-in", 951, 669, "side"], ["square", 720, 780], ["land", 874, 402], ["land-s", 667, 375],
  ["ipad-mini", 744, 1133], ["ipad-land", 1180, 820], ["ipad-pro", 1032, 1376], ["ipad-split", 507, 1024], ["ipad-third", 375, 1024], ["ipad-narrow", 320, 1366], ["ipad-half-13", 678, 1024], ["ipad-2third", 981, 1024], ["ipad-window", 640, 520], ["web", 1440, 900], ["web-narrow", 900, 600], ["web-wide", 2200, 1100]].filter((v) => !ONLY || ONLY.includes(v[0]));
const AUDIT = () => window.Tour.layoutIssues();
const SHEET_MAX = 16000;      // the tallest overview image, in pixels (the browser cannot capture a much taller window)
const env = await start({ headless: true });
const report = {};
for (const lang of LANGS) for (const [name, w, h, side] of VPS) {
  const page = await env.newPage({ width: w, height: h });
  await openPlayer(page, { lang, timeout: 15000 });
  // foldables (the two screens of an iPhone Duo): a system strip on the right. Not readable from a web page, so the values measured in the simulator are written in (right safe area 84, bottom 34, screen radius 55)
  if (side) await page.eval(() => { const r = document.documentElement; r.style.setProperty("--native-r", "84px"); r.style.setProperty("--native-b", "34px"); r.style.setProperty("--screen-r", "55px"); r.classList.add("side-dock"); });
  await page.eval(async () => {
    window.Tour = await import("/test/player/layout-audit.js");
    await T.load(Tour.SONGS);
    await T.analyzed(40000);
    const L = window.__player; await L.playTrack(L.lib.tracks[2]); await T.sleep(600); if (L.player.playing) document.querySelector("#play").click();
  });
  await sleep(900);
  const key = `${lang} ${name} ${w}×${h}`, shots = []; report[key] = {};
  const check = async (state, { dyn = false } = {}) => {
    if (dyn) { await sleep(90); const mid = (await page.eval(AUDIT)).filter((x) => /^(horizontal scroll|vertical scroll)/.test(x)); if (mid.length) report[key][state + " (mid-transition)"] = mid; }
    await sleep(dyn ? 1000 : 400);
    const issues = await page.eval(AUDIT); if (issues.length) report[key][state] = issues;
    const f = `${OUT}/${lang}-${name}-${String(shots.length).padStart(2, "0")}.png`; await page.screenshot(f); shots.push([state, f]);
  };
  const esc = async () => { await page.key("Escape"); await sleep(500); };
  const js = (code) => page.eval(code);
  try {
    await check("main");
    await js(`document.querySelector("#listBtn").click()`); await check("list expanded", { dyn: true });
    await js(`document.querySelector("#sortBtn").click()`); await check("sort menu", { dyn: true }); await esc();
    await js(`document.querySelector("#listBtn").click()`); await sleep(800);
    await page.key("d"); await check("detail view", { dyn: true }); await page.key("d"); await sleep(800);
    await js(`(document.querySelector("#sideMenu").offsetParent ? document.querySelector("#sideMenu") : document.querySelector("#menuBtn")).click()`); await check("settings", { dyn: true });
    await js(`document.querySelector(".quick-settings .page.main, #pages .page.main").scrollTop = 99999`); await check("settings (scrolled to the bottom)");
    for (const p of ["pitch", "metro", "eq", "comp", "models", "keys", "log", "licenses"]) {
      await js(`document.querySelector('[data-go="${p}"].nav-main').click()`); await check("settings · " + p, { dyn: true });
      if (p === "comp") { await js(`document.querySelector('#compPresets [data-v="custom"]').click()`); await check("settings · comp · advanced"); await js(`document.querySelector('#compPresets [data-v="medium"]').click()`); }
      await js(`document.querySelector('.page.sub[data-name="${p}"] .nav-back').click()`); await sleep(600);
    }
    await esc(); await js(`if (document.querySelector("#quick").classList.contains("open")) (document.querySelector("#sideMenu").offsetParent ? document.querySelector("#sideMenu") : document.querySelector("#menuBtn")).click()`); await sleep(600);
    await page.longPress("#speedKnob", 750); await check("knob menu", { dyn: true }); await esc();
    await js(`(() => { const L = window.__player, r = document.querySelector("#list .track"); r.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: r.getBoundingClientRect().top + 10 })); })()`); await check("song menu", { dyn: true });
    await js(`document.querySelector("#rmExport").click()`); await check("export panel", { dyn: true }); await esc();
    await js(`(async () => { const L = window.__player; await Tour.addStandInModel(L); await Tour.seedStems(L, L.lib.tracks[2]); await L.stemPanel.open(L.lib.tracks[2]); })()`); await check("separation · setup", { dyn: true });
    await js(`document.querySelector("#stGo").click()`); await sleep(600); await check("separation · running (mini-game)");
    await sleep(8500); await check("separation · result");
    await js(`document.querySelector("#stClose").click()`); await sleep(700);
    await js(`document.body.classList.add("no-songs")`); await check("no songs (style)"); await js(`document.body.classList.remove("no-songs")`);
    // dynamic: without reloading, swap the window between portrait and landscape and back
    // foldables do not swap orientation; they switch to the other screen (folded ↔ unfolded)
    const [w2, h2] = side ? (w < 600 ? [951, 669] : [466, 678]) : [h, w];
    await page.cdp.send("Emulation.setDeviceMetricsOverride", { width: w2, height: h2, deviceScaleFactor: 2, mobile: false }); await check("rotated to " + w2 + "×" + h2, { dyn: true });
    await js(`(document.querySelector("#sideMenu").offsetParent ? document.querySelector("#sideMenu") : document.querySelector("#menuBtn")).click()`); await check("after rotation · settings", { dyn: true }); await esc();
    await page.cdp.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 2, mobile: false }); await check("rotated back", { dyn: true });
  } catch (err) { report[key]["script error"] = [String(err.message).split("\n")[0]]; }
  if (page.errors.length) report[key]["page errors"] = [...new Set(page.errors)].slice(0, 5);
  // overview: all screens of this screen size stitched into one image
  const sheet = await env.newPage({ width: 1500, height: 100 });
  const tile = Math.min(300, Math.round(260 * Math.max(1, w / h))), html = `<body style="margin:0;background:#888;font:12px system-ui;display:flex;flex-wrap:wrap;gap:6px;padding:6px">` + shots.map(([s, f]) => `<figure style="margin:0"><img src="data:image/png;base64,${fs.readFileSync(f).toString("base64")}" style="width:${tile}px;display:block"><figcaption style="color:#fff;width:${tile}px">${s}</figcaption></figure>`).join("") + `</body>`;
  await sheet.goto("/player/theme-boot.js"); await sheet.eval((h) => { document.open(); document.write(h); document.close(); }, html); await sleep(1500);
  const full = await sheet.eval(() => document.documentElement.scrollHeight);
  await sheet.cdp.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: Math.min(full, SHEET_MAX), deviceScaleFactor: 1, mobile: false }); await sleep(400);
  await sheet.screenshot(`${OUT}/sheet-${lang}-${name}.png`);
  if (full > SHEET_MAX) console.log(`${lang} ${name}: the overview is ${full} px tall, the image stops at ${SHEET_MAX} px (the last screens are missing from it; report.json has them all)`);
  for (const [, f] of shots) fs.unlinkSync(f);
  await sheet.close(); await page.close();
  const n = Object.values(report[key]).reduce((a, b) => a + b.length, 0); console.log(`${key}: ${shots.length} screens, ${n} issues`);
}
fs.writeFileSync(`${OUT}/report.json`, JSON.stringify(report, null, 1));
await env.stop();
