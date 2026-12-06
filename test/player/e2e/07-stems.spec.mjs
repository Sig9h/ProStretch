// the stems panel (previewing separation results, per-stem adjustments, export). No model is really run: the test song's "stems" are four pure tones written straight into storage
import { assert, boot, until, near } from "./util.mjs";

/** make stems for this song (a pure tone of a different pitch per stem), then open the stems panel at the result page */
async function openStems(page, title, { sec = 24 } = {}) {
  await page.eval(async (title, sec) => {
    const L = window.__player, t = T.track(title), stems = L.stemsUi.stems, sr = 44100, length = sr * sec + 123, block = sr * 5, blocks = Math.ceil(length / block), names = ["vocals", "drums", "bass", "other"];
    const d = await stems.db(), put = (store, v, k) => new Promise((res, rej) => { const r = d.transaction(store, "readwrite").objectStore(store).put(v, k); r.onsuccess = res; r.onerror = () => rej(r.error); });
    for (let k = 0; k < blocks; k++) {
      const count = Math.min(block, length - k * block), pcm = new Int16Array(count * 8);
      for (let s = 0; s < 4; s++) for (let ch = 0; ch < 2; ch++) { const o = (s * 2 + ch) * count, f = (220 * (s + 1) * 2 * Math.PI) / sr; for (let j = 0; j < count; j++) pcm[o + j] = Math.round(6000 * Math.sin((k * block + j) * f)); }
      await put("pcm", pcm, [t.key, k]);
    }
    await put("info", { model: "test", stems: names, full: true, sampleRate: sr, length, block, blocks, sec: 1, at: Date.now(), scale: 1 }, t.key);
    // the panel only opens with a model installed: install an empty shell (it is never run, since the result already exists)
    await stems.addModel({ id: "test", name: "Test model", family: "scnet", stems: names, sampleRate: sr, nfft: 4096, hop: 1024, chunk: sr * 11 }, new ArrayBuffer(8));
    L.stemsUi.openPage();
    await T.until(() => L.stemsUi.installed().length > 0, 6000, "model list refreshed");
    const sp = L.stemPanel;
    await sp.open(t);
    await T.until(() => !!sp.have, 6000, "the panel has read this song's stems");
    await sp._showResult();
    await T.until(() => sp.stage === "result" && sp.mix && sp.rows.length === 4 && document.querySelector("#stemSheet").classList.contains("open"), 6000, "result page");
    await T.sleep(700);                                                               // the panel slides up: wait for it to settle
  }, title, sec);
}
const sp = (page, fn, ...args) => page.eval(`(${fn.toString()})(window.__player.stemPanel, ...${JSON.stringify(args)})`);

export default (test) => {
  test("result page: all four stems listed, each with solo / mute, a playback strip below", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openStems(page, "a120");
    const s = await page.eval(() => ({ rows: document.querySelectorAll("#stTracks .st-track").length, play: T.visible("#stPlay"), time: document.querySelector("#stTime").textContent, go: document.querySelector("#stGo").textContent.trim(), seg: window.__player.stemPanel.mix.segments }));
    assert.equal(s.rows, 4); assert.ok(s.play); assert.match(s.time, /0:00 \/ 0:24/); assert.match(s.go, /导出/);
    assert.ok(s.seg >= 3, "24 s split into at least three chunks (10 s each)");
  });
  test("tapping a stem opens its controls growing from nothing, and tapping again shrinks them away", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await openStems(page, "a120");
    await page.click("#stTracks .st-track .st-open");
    await sleep(90);
    const mid = await page.eval(() => { const m = document.querySelector("#stTracks .st-track .st-more"); return { h: m.getBoundingClientRect().height, running: m.getAnimations().length }; });
    await sleep(500);
    const full = await page.eval(() => { const r = document.querySelector("#stTracks .st-track"), m = r.querySelector(".st-more"); return { h: m.getBoundingClientRect().height, open: r.classList.contains("open"), expanded: r.querySelector(".st-open").getAttribute("aria-expanded") }; });
    assert.ok(mid.running > 0 && mid.h < full.h - 4, `part-way it is still growing (${mid.h} of ${full.h})`);
    assert.ok(full.open && full.h > 60); assert.equal(full.expanded, "true");
    await page.click("#stTracks .st-track .st-open");
    await sleep(90);
    assert.equal(await page.eval(() => document.querySelector("#stTracks .st-track").classList.contains("open")), true, "still there while shrinking");
    await sleep(400);
    const shut = await page.eval(() => { const r = document.querySelector("#stTracks .st-track"); return { open: r.classList.contains("open"), expanded: r.querySelector(".st-open").getAttribute("aria-expanded") }; });
    assert.equal(shut.open, false); assert.equal(shut.expanded, "false");
  });
  test("Trap the Note: a step swells the note in place and glides it to the next cell, never further than between the two cells", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    const r = await page.eval(async () => {
      const { MiniGame } = await import("./stems/mini-game.js");
      const host = document.createElement("div"); host.style.cssText = "position:fixed;left:20px;top:200px;width:340px;z-index:99999"; document.body.append(host);
      const g = new MiniGame(host), note = host.querySelector(".mg-note"), centre = () => { const b = note.getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; };
      const from = centre(), free = g.cells.findIndex((c, i) => !g.wall[i] && i !== g.at);
      g.cells[free].click();
      const seen = []; let width = 0;
      const t0 = performance.now();
      while (performance.now() - t0 < 900) { seen.push(centre()); width = Math.max(width, note.getBoundingClientRect().width); await new Promise((f) => requestAnimationFrame(f)); }
      const to = centre(); host.remove();
      const lo = [Math.min(from[0], to[0]) - 2, Math.min(from[1], to[1]) - 2], hi = [Math.max(from[0], to[0]) + 2, Math.max(from[1], to[1]) + 2];
      return { from, to, width, outside: seen.filter(([x, y]) => x < lo[0] || x > hi[0] || y < lo[1] || y > hi[1]).length, moved: Math.hypot(to[0] - from[0], to[1] - from[1]) };
    });
    assert.ok(r.moved > 20, `the note moved one cell (${r.moved.toFixed(0)} px)`);
    assert.equal(r.outside, 0, "its centre stays between the cell it left and the cell it lands on");
    assert.ok(r.width > 34, `it swelled on the way (${r.width.toFixed(1)} px wide at most)`);
  });
  test("preview: it plays, carries on across chunk seams; the position stays put after pausing", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await openStems(page, "a120");
    await sp(page, (p) => p.seek(8));
    await page.click("#stPlay");
    await until(page, () => window.__player.stemPanel.playing, "preview playing", 10000);
    await until(page, () => window.__player.stemPanel._now() > 11.5, "played past the 10 s seam", 10000);
    assert.equal(await sp(page, (p) => p.playing), true, "still playing past the seam");
    await page.click("#stPlay");
    await until(page, () => !window.__player.stemPanel.playing, "paused");
    const a = await sp(page, (p) => p._now()); await sleep(400);
    near(await sp(page, (p) => p._now()), a, 0.01, "the position stays put after pausing");
    // the bar by keyboard
    const bar = (key) => page.eval((key) => { const el = document.querySelector("#stSeek"); el.focus(); el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); return { at: window.__player.stemPanel._now(), focused: document.activeElement === el, now: Number(el.getAttribute("aria-valuenow")) }; }, key);
    const right = await bar("ArrowRight"), left = await bar("ArrowLeft"), page30 = await bar("PageUp"), home = await bar("Home"), end = await bar("End");
    assert.ok(right.focused, "the bar takes the focus");
    near(right.at, a + 5, 0.05, "right arrow: 5 s on"); near(left.at, a, 0.05, "left arrow: 5 s back"); near(page30.at, Math.min(24, a + 30), 0.05, "Page Up: 30 s on, no further than the end");
    assert.equal(home.at, 0, "Home: the start"); assert.equal(home.now, 0); near(end.at, 24, 0.05, "End: the end"); assert.equal(end.now, 100);
  });
  test("mute and solo: only the stems that should be heard are", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openStems(page, "a120");
    await page.click("#stPlay");
    await until(page, () => window.__player.stemPanel.playing, "playing", 10000);
    const gains = () => sp(page, (p) => p.rows.map((r) => (r.el.classList.contains("muted") ? 0 : 1)));
    assert.deepEqual(await gains(), [1, 1, 1, 1]);
    /** the button marked S (solo) or M (mute) on stem n */
    const flag = async (n, text) => { await page.eval((n, text) => { for (const e of document.querySelectorAll("[data-e2e-flag]")) e.removeAttribute("data-e2e-flag"); [...document.querySelectorAll("#stTracks .st-track")][n].querySelectorAll(".st-flag").forEach((b) => { if (b.textContent.trim() === text) b.setAttribute("data-e2e-flag", "1"); }); }, n, text); await page.click("[data-e2e-flag]"); };
    await flag(1, "M");
    assert.deepEqual(await gains(), [1, 0, 1, 1], "second stem muted");
    await flag(2, "S");
    assert.deepEqual(await gains(), [0, 0, 1, 0], "third stem solo: only it remains");
    await flag(2, "S");
    assert.deepEqual(await gains(), [1, 0, 1, 1], "solo cancelled: back to only the second stem muted");
  });
  test("formant scope set to advanced: with formants off it does not take over (plain 2 channels), turning them on attaches the vocal stem (4 channels), turning off switches back", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openStems(page, "a120");
    await page.eval(async () => {
      const L = window.__player; L.stemPanel.close();
      window.__loads = []; const load = L.player.load.bind(L.player); L.player.load = (ch, o) => { window.__loads.push(ch.length); return load(ch, o); };
      L.settings.formantOn = false; L.settings.formantMode = "advanced"; document.querySelector("#formantOn").checked = false;
      await L.playTrack(T.track("a120"), { autoplay: false, dir: 0 });
    });
    const look = () => page.eval(() => ({ loads: window.__loads.slice(), hidden: document.querySelector("#formantModeRow").hidden, off: document.querySelector("#formantModeRow").classList.contains("off"), disabled: [...document.querySelectorAll("#formantMode button")].every((b) => b.disabled), note: document.querySelector("#formantModeNote").textContent }));
    await until(page, () => window.__loads.length >= 1 && !document.querySelector("#formantModeRow").hidden, "song loaded, scope row shown");
    let s = await look();
    assert.deepEqual(s.loads, [2], "formants off: loaded as plain 2 channels");
    assert.ok(s.off && s.disabled, "the scope row is greyed out and cannot be tapped"); assert.match(s.note, /共振峰已关闭/);
    await page.eval(() => document.querySelector("#formantOn").click());
    await until(page, () => window.__loads.length >= 2, "formants on: reloaded");
    s = await look();
    assert.deepEqual(s.loads, [2, 4], "formants on: the vocal stem attached (4 channels)");
    assert.ok(!s.off && !s.disabled, "the scope row can be tapped"); assert.match(s.note, /只调整人声/);
    await page.eval(() => document.querySelector("#formantOn").click());
    await until(page, () => window.__loads.length >= 3, "formants off: back to plain");
    assert.deepEqual((await look()).loads, [2, 4, 2]);
  });
  test("pitch-shifting one stem on its own: this stem goes through the engine, starts rendering by itself after a second, and plays", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openStems(page, "a120");
    await sp(page, (p) => { p.rows[0].pitch = 3; p._dirty(); });
    assert.equal(await sp(page, (p) => p.mix.has(p.rows[0].name, 0)), false, "just changed: the chunk kept before is discarded, the new one not computed yet (it starts after a second)");
    await until(page, () => { const p = window.__player.stemPanel; return p.mix.heavy(p.rows[0].name) && p.mix.has(p.rows[0].name, 0); }, "rendered the first chunk by itself after a second", 15000);
    await page.click("#stPlay");
    await until(page, () => window.__player.stemPanel.playing && window.__player.stemPanel._now() > 0.5, "the pitch-shifted stem plays", 10000);
  });
  test("overall tempo: the total length follows (×2 = half as long)", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openStems(page, "a120");
    const x = await sp(page, (p) => { p.speed.set(0.5); p._dirty(); return p._speedOf(p.speed.value); });      // the tempo bar's scale is not linear: ask it what multiplier it is at now
    assert.ok(x > 1.2, `moving right speeds up (×${x})`);
    await until(page, (x) => Math.abs(window.__player.stemPanel.mix.duration - 24 / x) < 0.15, "total length = 24 s ÷ factor", 15000, x);
    assert.match(await page.eval(() => document.querySelector("#stTime").textContent), new RegExp(`/ 0:${String(Math.floor(24 / x)).padStart(2, "0")}`));
  });
  test("exporting to one file: the right length, a 24-bit WAV", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openStems(page, "a120");
    await page.eval(() => { window.__playerLastExport = null; });
    await page.click("#stGo");
    await until(page, () => !!window.__playerLastExport && !window.__player.stemPanel.exporting, "export finished", 60000);
    const f = await page.eval(async () => ({ name: window.__playerLastExport.name, ...(await T.wavInfo(window.__playerLastExport.blob)) }));
    assert.equal(f.bits, 24); assert.equal(f.channels, 2); assert.equal(f.rate, 44100);
    near(f.frames / f.rate, 24, 0.02, "length");
  });
  test("Model Hub: default models (listed in the bundled source) have no delete button, other models do", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    const rows = await page.eval(async () => {
      const L = window.__player, ui = L.stemsUi, shell = (id, name) => ui.stems.addModel({ id, name, family: "scnet", stems: ["drums", "bass", "other", "vocals"], sampleRate: 44100, nfft: 4096, hop: 1024, chunk: 132300 }, new ArrayBuffer(8));
      ui.c.extraSources = ["/models/models.json"];                                    // like an app build: the source shipped with the package (containing only SCNet-Tran)
      await shell("scnet-tran", "SCNet-Tran"); await shell("mine", "Mine");
      const read = () => [...document.querySelectorAll("#mdInstalled .md-row")].map((r) => ({ name: r.querySelector(".md-main span").textContent, del: !!r.querySelector(".md-btn") }));
      // the sources are held back until both models are listed: that is the moment "before the source has been read"
      let release; const held = new Promise((r) => (release = r)), fetchSource = ui.stems.fetchSource;
      ui.stems.fetchSource = async (...args) => { await held; return fetchSource.apply(ui.stems, args); };
      ui.state.fixedIds = null; ui.openPage();
      await T.until(() => read().length >= 2, 6000, "both models listed");
      const early = read(), unread = ui.state.fixedIds === null;
      release(); ui.stems.fetchSource = fetchSource;
      await T.until(() => ui.state.fixedIds && ui.state.fixedIds.has("scnet-tran") && read().length >= 2, 6000, "read the bundled source");
      const out = { early, unread, late: read() };
      await ui.stems.removeModel("scnet-tran"); await ui.stems.removeModel("mine"); ui.c.extraSources = []; ui.state.fixedIds = null; await ui.refreshInstalled();
      return out;
    });
    const by = (list, n) => list.find((r) => r.name === n);
    assert(rows.unread && rows.early.length >= 2 && rows.early.every((r) => !r.del), `both models listed without delete buttons before the source is read: ${JSON.stringify(rows.early)}`);
    assert(by(rows.late, "SCNet-Tran") && !by(rows.late, "SCNet-Tran").del, "the default model has no delete button");
    assert(by(rows.late, "Mine") && by(rows.late, "Mine").del, "a model installed by the user has a delete button");
  });
  test("models shipped with the package: installed automatically at start-up (no download tap), not installed twice, and the one installed is chosen by default", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    const r = await page.eval(async () => {
      const L = window.__player, ui = L.stemsUi, ids = async () => (await ui.stems.models()).map((m) => m.id);
      const before = await ids(), was = L.settings.stemModel;
      L.settings.stemModel = "";
      ui.c.bundledSources = ["/test/player/e2e/fixtures/models.json"]; ui.c.extraSources = ["/test/player/e2e/fixtures/models.json"];
      await ui.installBundled();
      const after = await ids(), chosen = L.settings.stemModel, shown = ui.installed().map((m) => m.id);
      const rec = await ui.stems.modelBytes("tiny"), bytes = rec ? rec.bytes.byteLength : 0;
      await ui.installBundled();                                                       // once more: not installed twice
      const again = await ids();
      ui.openPage(); await T.until(() => ui.state.fixedIds && ui.state.fixedIds.has("tiny"), 6000, "read the bundled source");
      const del = !![...document.querySelectorAll("#mdInstalled .md-row")].find((row) => /Tiny/.test(row.textContent))?.querySelector(".md-btn");
      await ui.stems.removeModel("tiny"); ui.c.bundledSources = []; ui.c.extraSources = []; ui.state.fixedIds = null; L.settings.stemModel = was; await ui.refreshInstalled();
      return { before, after, chosen, shown, bytes, again, del };
    });
    assert(!r.before.includes("tiny") && r.after.includes("tiny") && r.shown.includes("tiny"), "installed, and listed as installed");
    assert.equal(r.bytes, 26, "what was installed is the file in the package");
    assert.equal(r.chosen, "tiny", "no model was chosen: it is chosen");
    assert.equal(r.again.filter((x) => x === "tiny").length, 1, "not installed twice");
    assert(!r.del, "it is a default model: no delete button");
  });
  test("mini-game: winning shows “Play Again” and the panel size does not change; the ring of blocks around the note circles, and stops when a new round starts", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    const r = await page.eval(async () => {
      const { MiniGame } = await import("/player/stems/mini-game.js");
      const sheet = document.querySelector("#stemSheet"); sheet.classList.add("open"); sheet.inert = false; sheet.dataset.stage = "busy";
      const host = document.querySelector("#stGame"); host.replaceChildren();
      const g = new MiniGame(host), size = () => { const b = sheet.getBoundingClientRect(), h = host.getBoundingClientRect(); return [b.top, b.height, h.height].map(Math.round).join(","); };
      await T.until(async () => { const a = size(); await T.sleep(250); return a === size(); }, 6000, "panel slid up and settled");
      const before = size(), odd = Math.floor(g.at / 9) & 1, r0 = Math.floor(g.at / 9), c0 = g.at % 9;
      const ring = (odd ? [[-1, 0], [-1, 1], [0, -1], [0, 1], [1, 0], [1, 1]] : [[-1, -1], [-1, 0], [0, -1], [0, 1], [1, -1], [1, 0]]).map(([dr, dc]) => (r0 + dr) * 9 + c0 + dc);
      for (const i of ring) { g.wall[i] = 0; g.cells[i].disabled = false; }
      for (const i of ring.slice(1)) g.wall[i] = 1;                                   // leave one gap; tapping it = fully trapped
      g._tap(ring[0]); await T.sleep(900);
      const out = { before, won: g.over && g.wins === 1, after: size(), again: !g.again.hidden, loops: g.loops.length, running: g.loops.every((a) => a.playState === "running"), caught: g.note.classList.contains("caught") };
      g.again.click(); await T.sleep(200);
      out.restarted = size(); out.loopsAfter = g.loops.length;
      host.replaceChildren(); host.className = ""; sheet.classList.remove("open"); sheet.inert = true; sheet.dataset.stage = "setup";
      return out;
    });
    assert(r.won && r.again && r.caught, "trapped: counts as a win, “Play Again” shown");
    assert(r.after === r.before && r.restarted === r.before, `panel and game sizes unchanged (${r.before} → ${r.after} → ${r.restarted})`);
    assert(r.loops === 6 && r.running, `the six blocks around it circle (${r.loops})`);
    assert(r.loopsAfter === 0, "new round: the circling animation stops");
  });
  test("separating every song: the top bar shows which song, the percentage and the time left (hours when it is that long), and the screen is kept on without an error", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    const r = await page.eval(async () => {
      const ui = window.__player.stemsUi, bar = document.querySelector("#batchBar"), text = document.querySelector("#bbText"), out = { hiddenBefore: bar.hidden };
      out.times = [ui.hms(0), ui.hms(75), ui.hms(3599.6), ui.hms(3700)];
      // a batch a minute in: 3 songs, the first half done, over five hours of music in all
      Object.assign(ui.batch, { on: true, stop: false, i: 0, n: 3, t0: performance.now() - 60000, secDone: 30, curSec: 100, totalSec: 20000 });
      ui.state.jobPct = 0.5; ui.barEta.at = 0; ui.renderBar();
      out.shown = !bar.hidden; out.text = text.textContent;
      await ui.awake.set(true); await ui.awake.set(false);
      ui.batch.on = false; ui.renderBar(); out.hiddenAfter = bar.hidden;
      return out;
    });
    assert.deepEqual(r.times, ["0:00", "1:15", "1:00:00", "1:01:40"], "minutes and seconds; hours once past an hour");
    assert(r.hiddenBefore && r.shown && r.hiddenAfter, "the bar shows only while a batch runs");
    assert(/1\/3 · 50% · ~4:09:00$/.test(r.text), `song 1 of 3, 50%, 80 s of music done in 60 s → 19920 s left take 4:09:00 (${r.text})`);
  });
  test("closing the panel: the preview stops and resources are released", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openStems(page, "a120");
    await page.click("#stPlay");
    await until(page, () => window.__player.stemPanel.playing, "playing", 10000);
    await page.click("#stClose");
    await until(page, () => !document.querySelector("#stemSheet").classList.contains("open"), "panel closed");
    assert.equal(await sp(page, (p) => !!p.playing), false, "preview stopped");
    assert.equal(await sp(page, (p) => !!p.ctx), false, "audio device closed");
  });
  test("an A–B loop survives the reload that switching formants causes (same song, another kind of source)", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openStems(page, "a120");
    await page.eval(async () => {
      const L = window.__player; L.stemPanel.close();
      window.__loads = 0; const load = L.player.load.bind(L.player); L.player.load = (ch, o) => { window.__loads++; return load(ch, o); };
      L.settings.formantOn = false; L.settings.formantMode = "advanced"; document.querySelector("#formantOn").checked = false;
      await L.playTrack(T.track("a120"), { autoplay: true, dir: 0 });
    });
    await until(page, () => window.__loads >= 1 && window.__player.player.playing && window.__player.player.position > 0.2, "playing", 15000);
    await page.eval(() => { const L = window.__player.loop; L.put([{ a: 4, b: 8 }]); L.use(0); if (!L.state.on) L.toggle(); });
    await until(page, () => window.__player.loop.state.on && !!window.__player.player.loop, "loop 4 – 8 on");
    await page.eval(() => document.querySelector("#formantOn").click());
    await until(page, () => window.__loads >= 2 && !!window.__player.player.loop, "reloaded with the vocal stem, the loop put back", 15000);
    const s = await page.eval(() => ({ ui: window.__player.loop.state, engine: window.__player.player.loop }));
    assert.equal(s.ui.on, true); near(s.ui.a, 4, 1e-6, "in point"); near(s.ui.b, 8, 1e-6, "out point");
    near(s.engine.a, 4, 1e-6, "the player's in point"); near(s.engine.b, 8, 1e-6, "the player's out point");
  });
};
