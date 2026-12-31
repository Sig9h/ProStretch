// readme-images.mjs — renders the images used by the root README: the header banner (dark and light) and the phone screenshots.
// Everything is drawn in the headless Chrome the end-to-end tests use (test/player/e2e/harness.mjs):
//   banner      the player's glow-wave shader (player/widgets/glow.js, adapted from aaaa-zhen's glsl-playground; see its header) across the width, behind the app icon
//               (app/resources/logo-preview-{dark,default}.png, the system Liquid Glass renders that render-logo.mjs writes)
//   screenshots the real player with the songs that come with it (player/samples). Playback is muted.
//               The stem view shows a real separation, so the model has to be in models/ (models/README.md says how to get it).
//
//   node tools/readme-images.mjs            → docs/images/banner-{dark,light}.webp and docs/images/screen-*.webp
//   node tools/readme-images.mjs banner     → only the banners
//   node tools/readme-images.mjs screens    → only the screenshots
//   node tools/readme-images.mjs library detail settings   → only these screenshots (all but `stems` need no model)
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import { start } from "../test/player/e2e/harness.mjs";

const ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "docs/images");
const only = process.argv.slice(2), wanted = (name, group) => !only.length || only.includes("all") || only.includes(group) || only.includes(name);
fs.mkdirSync(OUT, { recursive: true });

// The banner: a wide strip (shown about 840–1010 px wide on GitHub, so drawn at 2.5×). Phase 0 puts a zero crossing of the wave in the
// middle, where the colour bands fan out widest, right behind the icon. Rounded corners, so on a page of the other theme it reads as a card
// rather than a hard rectangle. All images are WebP: soft gradients compress well, and transparency keeps the rounded corners
const BANNER = { w: 2560, h: 880, unit: 330, phase: 0, amp: 0.5, spread: 1.05, glow: 0.03, icon: 340, radius: 56 };
const QUALITY = 0.9;
// Phone screenshots: the app as an iPhone of this size shows it (402 × 874 pt at 2×, the size the screen audit also checks). The page is told it runs on an iPhone,
// so it takes the iOS paths (the .webkit style rules, the screen radius from shell.js's table), and gets that phone's safe areas the way the app's shell.js would.
// corner: the screen's outline, measured from the simulator's screen mask (xcrun simctl io <udid> screenshot --mask alpha) — how far in from the side edge
// the screen starts on each 1 pt row, counted from the top (or bottom) edge. It is not a circle: it eases into the straight edges over about 75 pt.
const PHONE = { w: 402, h: 874, safe: { t: 62, b: 34 },
  ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  corner: [63.2, 53.6, 48.1, 44.1, 40.8, 38.0, 35.5, 33.3, 31.3, 29.5, 27.9, 26.3, 24.9, 23.5, 22.3, 21.1, 20.0, 18.9, 17.9, 16.9, 16.0, 15.1, 14.3, 13.5, 12.8, 12.1, 11.4, 10.7, 10.1, 9.5, 9.0, 8.4, 7.9, 7.4, 7.0, 6.5, 6.1, 5.7, 5.3, 4.9, 4.6, 4.3, 4.0, 3.7, 3.4, 3.1, 2.9, 2.6, 2.4, 2.2, 2.0, 1.8, 1.7, 1.5, 1.4, 1.2, 1.1, 1.0, 0.9, 0.8, 0.7, 0.6, 0.5, 0.5, 0.4, 0.4, 0.3, 0.3, 0.2, 0.2, 0.2, 0.1, 0.1, 0.1, 0.1, 0.05] };
// The songs in the screenshots are the ones that come with the player (player/samples): which title each screen shows
const SONG = { library: "Happy Code", detail: "お待たせさよなら", settings: "Ichirin Final", stems: "Happy Code" };

const env = await start();
try {
  if (wanted("banner", "banner")) for (const theme of ["dark", "light"]) await banner(theme);
  {
    // the main screen a minute into a song, where the wave moves
    await screen("library", "dark", async (page) => { await playRow(page, SONG.library); await page.eval(() => window.__player.player.seek(60)); await sleep(7000); });
    // song details with a saved 16-beat A–B loop (Snap to Beat puts both ends on the grid)
    await screen("detail", "light", async (page) => {
      await playRow(page, SONG.detail); await pause(page); await page.key("d"); await sleep(1200);
      const beat = await page.eval((title) => 60 / window.__player.lib.tracks.find((t) => t.title.startsWith(title)).bpm, SONG.detail);
      const at = async (sec, button) => { await page.eval((sec) => window.__player.player.seek(sec), sec); await sleep(300); await page.click(button); await sleep(400); };
      await at(60, "#dtA"); await at(60 + 16 * beat, "#dtB"); await page.click("#dtSave"); await sleep(600);
      await page.eval((sec) => window.__player.player.seek(sec), 60 + 6 * beat); await sleep(1200);
    });
    await screen("settings", "dark", async (page) => {
      await playRow(page, SONG.settings); await pause(page);
      await page.eval(() => (document.querySelector("#sideMenu").offsetParent ? document.querySelector("#sideMenu") : document.querySelector("#menuBtn")).click());
      await sleep(1400);
    });
    // a real separation with the model in models/ (a few minutes of computing)
    await screen("stems", "light", async (page) => {
      await page.eval(openStems, SONG.stems);
      await sleep(900); await page.click("#stGo");
      await page.waitFor(() => !!document.querySelector('[data-stage="result"]'), { timeout: 1500000, what: "the separation to finish" });
      await sleep(2500);
    }, { separate: true });
  }
} finally { await env.stop(); }

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** the header banner for one theme: background, the wave's soft light, the wave, the icon with a soft shadow */
async function banner(theme) {
  const icon = "data:image/png;base64," + fs.readFileSync(path.join(ROOT, `app/resources/logo-preview-${theme === "dark" ? "dark" : "default"}.png`)).toString("base64");
  const page = await env.newPage({ width: 800, height: 600 });
  await page.goto("/__readme_blank");
  const data = await page.eval(async ({ B, icon, light }) => {
    document.documentElement.innerHTML = "<body style='margin:0'></body>";
    const { GlowWave } = await import("/player/widgets/glow.js");
    const W = B.w, H = B.h;
    const c = document.createElement("canvas"); c.width = W; c.height = H; document.body.appendChild(c);
    const g = new GlowWave(c); if (!g.ok) throw new Error("no WebGL");
    const gl = g.gl, u = g.u;
    gl.viewport(0, 0, W, H);
    gl.uniform2f(u.uRes, W, H); gl.uniform1f(u.uMidY, H / 2); gl.uniform1f(u.uUnit, B.unit); gl.uniform1f(u.uHalfW, W / 2);
    gl.uniform1f(u.uPhase, B.phase); gl.uniform1f(u.uAmp, B.amp); gl.uniform1f(u.uSpread, B.spread); gl.uniform1f(u.uGlow, B.glow); gl.uniform1f(u.uRipple, 0.1);
    gl.uniform1f(u.uLight, light ? 1 : 0);
    gl.uniform3f(u.uCore, ...g.core); g.pal.forEach((v, i) => gl.uniform3f(u["uPal" + i], ...v)); g.dpal.forEach((v, i) => gl.uniform3f(u["uDark" + i], ...v));
    gl.disable(gl.SCISSOR_TEST); gl.clear(gl.COLOR_BUFFER_BIT); gl.drawArrays(gl.TRIANGLES, 0, 3);
    const out = document.createElement("canvas"); out.width = W; out.height = H; const o = out.getContext("2d");
    o.beginPath(); o.roundRect(0, 0, W, H, B.radius); o.clip();
    // background: the app icon's colours (deep indigo to near black; light: cool near-white), a few very soft colour patches
    const base = o.createLinearGradient(0, 0, W * 0.6, H * 1.4);
    (light ? [[0, "#fbfbff"], [0.55, "#eef0fb"], [1, "#e2e8f8"]] : [[0, "#1d1a42"], [0.5, "#0f0d26"], [1, "#05050d"]]).forEach(([p, col]) => base.addColorStop(p, col));
    o.fillStyle = base; o.fillRect(0, 0, W, H);
    const patches = light ? [[0.08, 0.1, 0.5, "rgba(255,255,255,.9)"], [0.9, 0.15, 0.45, "rgba(214,208,255,.55)"], [0.85, 0.95, 0.5, "rgba(178,232,250,.45)"]]
      : [[0.08, 0, 0.55, "rgba(86,70,190,.28)"], [0.95, 0.1, 0.4, "rgba(140,40,90,.2)"], [0.9, 1, 0.5, "rgba(10,70,190,.25)"]];
    for (const [x, y, r, col] of patches) {
      const gr = o.createRadialGradient(x * W, y * H, 0, x * W, y * H, r * W);
      gr.addColorStop(0, col); gr.addColorStop(1, col.replace(/[\d.]+\)$/, "0)")); o.fillStyle = gr; o.fillRect(0, 0, W, H);
    }
    // the wave lighting up the background: the same wave blurred and faint underneath
    o.save(); o.filter = `blur(${W * 0.03}px) saturate(1.3)`; o.globalAlpha = light ? 0.12 : 0.18; o.globalCompositeOperation = light ? "source-over" : "lighter"; o.drawImage(c, 0, 0); o.restore();
    o.drawImage(c, 0, 0);
    const img = new Image(); img.src = icon; await img.decode();
    const s = B.icon, x = (W - s) / 2, y = (H - s) / 2;
    o.save(); o.shadowColor = light ? "rgba(40,50,110,.28)" : "rgba(0,0,0,.55)"; o.shadowBlur = s * 0.18; o.shadowOffsetY = s * 0.06;
    o.drawImage(img, x, y, s, s); o.restore();
    return out.toDataURL("image/webp", B.quality);
  }, { B: { ...BANNER, quality: QUALITY }, icon, light: theme === "light" });
  await page.close();
  const file = path.join(OUT, `banner-${theme}.webp`);
  fs.writeFileSync(file, Buffer.from(data.split(",")[1], "base64"));
  console.log("ok", path.relative(ROOT, file));
}

/** one phone screenshot: open the player in the theme, load the songs, run `setup`, capture, round the corners */
async function screen(name, theme, setup, { separate = false } = {}) {
  if (!wanted(name, "screens")) return;
  const page = await env.newPage({ width: PHONE.w, height: PHONE.h });
  await page.cdp.send("Emulation.setDeviceMetricsOverride", { width: PHONE.w, height: PHONE.h, screenWidth: PHONE.w, screenHeight: PHONE.h, deviceScaleFactor: 2, mobile: false });
  await page.cdp.send("Emulation.setUserAgentOverride", { userAgent: PHONE.ua, platform: "iPhone" });
  await page.cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
  await page.goto("/player/theme-boot.js");
  await page.eval(() => localStorage.setItem("prostretch-settings", JSON.stringify({ lang: "en" })));
  await page.goto(`/player/index.html?mute=1&splash=0${separate ? "" : "&fakesep=1"}`);
  await page.waitFor(() => !!window.__player, { timeout: 15000, what: "player start" });
  // a browser has no safe areas: give the page the phone's, as the app's native side does (--native-*, see shell.js)
  await page.eval((safe) => { for (const [k, v] of Object.entries(safe)) document.documentElement.style.setProperty(`--native-${k}`, `${v}px`); }, PHONE.safe);
  await page.eval(loadSongs);
  await setup(page);
  await page.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });      // no hover highlight left where the last click was
  await sleep(500);
  const shot = path.join(OUT, `.tmp-${name}.png`);
  await page.screenshot(shot);
  const rounded = await page.eval(async ({ src, corner, pt, q }) => {
    const img = new Image(); img.src = src; await img.decode();
    const c = document.createElement("canvas"); c.width = img.width; c.height = img.height; const g = c.getContext("2d");
    // the screen's outline: the measured corner at each of the four corners, straight edges between
    const w = c.width, h = c.height, s = w / pt, n = corner.length;
    g.beginPath();
    for (let i = 0; i < n; i++) g.lineTo(corner[n - 1 - i] * s, (n - 1 - i + 0.5) * s);            // top left, coming up the left edge
    for (let i = 0; i < n; i++) g.lineTo(w - corner[i] * s, (i + 0.5) * s);                        // top right, going down
    for (let i = 0; i < n; i++) g.lineTo(w - corner[n - 1 - i] * s, h - (n - 1 - i + 0.5) * s);    // bottom right
    for (let i = 0; i < n; i++) g.lineTo(corner[i] * s, h - (i + 0.5) * s);                        // bottom left, going up
    g.closePath(); g.fill(); g.globalCompositeOperation = "source-in"; g.drawImage(img, 0, 0);      // a filled outline is antialiased, a clip() is not
    return c.toDataURL("image/webp", q);
  }, { src: "data:image/png;base64," + fs.readFileSync(shot).toString("base64"), corner: PHONE.corner, pt: PHONE.w, q: QUALITY });
  fs.unlinkSync(shot);
  if (page.errors.length) console.log(`  page errors in ${name}:`, [...new Set(page.errors)].slice(0, 3).join(" | "));
  await page.close();
  const file = path.join(OUT, `screen-${name}.webp`);
  fs.writeFileSync(file, Buffer.from(rounded.split(",")[1], "base64"));
  console.log("ok", path.relative(ROOT, file));
}

/** in the page: load the songs that come with the player (player/samples) and wait for their BPMs */
async function loadSongs() {
  window.__playerNoDownload = true; window.__player.mute(true);
  const L = window.__player;
  const names = await (await fetch("samples/index.json")).json();
  const files = await Promise.all(names.map(async (name) => new File([await (await fetch("samples/" + encodeURIComponent(name))).blob()], name, { type: "audio/mpeg", lastModified: 0 })));
  await L.loadFiles(files, { source: "files", open: false });
  const t0 = performance.now();
  while (performance.now() - t0 < 120000 && !(L.lib.tracks.length === names.length && L.lib.tracks.every((t) => t.status === "done" || t.status === "failed"))) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 900));                                   // the list header ("Analysing…") folds away
}

/** in the page: install the separation model from the repository's models folder (models/README.md says how to get it) and open the stem view for the song with this title */
async function openStems(title) {
  const L = window.__player, source = await (await fetch("/models/models.json")).json(), meta = source.models[0];
  const res = await fetch("/models/" + meta.url); if (!res.ok) throw new Error(`models/${meta.url} is missing: run models/get-model first`);
  await L.stemsUi.stems.addModel(meta, await res.arrayBuffer());
  await L.stemsUi.refreshInstalled(); await L.stemPanel.open(L.lib.tracks.find((t) => t.title.startsWith(title)));
}

/** start a song by clicking its row (a real click, so the browser lets audio start); playback stays muted */
async function playRow(page, title) {
  await page.eval((title) => { for (const el of document.querySelectorAll("[data-readme-row]")) el.removeAttribute("data-readme-row"); [...document.querySelectorAll("#list .track")].find((el) => el.querySelector(".t-title").textContent.startsWith(title)).setAttribute("data-readme-row", "1"); }, title);
  await page.click("[data-readme-row]");
  await sleep(3500);
}
async function pause(page) { await page.eval(() => { if (window.__player.player.playing) document.querySelector("#play").click(); }); await sleep(500); }
