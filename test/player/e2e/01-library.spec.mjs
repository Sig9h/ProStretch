// song list: loading, BPM measurement, sorting, search, folders, cached analysis
import { assert, boot, SONGS, titles, until, row, stored } from "./util.mjs";

export default (test) => {
  test("start-up: a blank page without songs, no errors", async ({ page, open }) => {
    await open();
    const s = await page.eval(() => ({ empty: T.visible("#empty"), rows: document.querySelectorAll("#list .track").length, pick: T.visible("#pickFiles"), title: document.querySelector("#titleText").textContent, api: Object.keys(window.__player).length }));
    assert.equal(s.rows, 0); assert.ok(s.empty, "the blank-page hint is visible"); assert.ok(s.pick, "the “choose songs” button is visible"); assert.ok(s.api > 10);
  });
  test("start-up: no errors in the English UI either, and the text is English", async ({ page, open }) => {
    await open("", { lang: "en" });
    const s = await page.eval(() => ({ play: document.querySelector("#play").getAttribute("aria-label"), title: document.querySelector("#titleText").textContent }));
    assert.equal(s.play, "Play"); assert.equal(s.title, "Not Playing");
  });
  test("blank page: the sample button loads the bundled sample songs, asked for as byte ranges", async ({ page, open }) => {
    await open();
    await page.eval(() => { window.__ranges = []; const f = window.fetch; window.fetch = (u, init) => { if (/\.mp3$/.test(String(u))) window.__ranges.push((init && init.headers && init.headers.Range) || null); return f(u, init); }; });
    await page.click("#trySamples");
    await until(page, () => window.__player.lib.tracks.length > 0, "sample songs in the list", 20000);
    const s = await page.eval(() => ({ ranges: window.__ranges, status: document.querySelector("#status").textContent }));
    assert.ok(s.ranges.length > 0 && s.ranges.every((r) => r === "bytes=0-"), `every song is requested as a range (${JSON.stringify(s.ranges)})`);
    assert.doesNotMatch(s.status, /HTTP/, "no error shown");
  });
  test("loading three songs: three rows, BPM measured as 120 / 100 / 140", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    assert.deepEqual(await titles(page), ["a120", "b100", "c140"]);
    const bpm = await page.eval(() => [...document.querySelectorAll("#list .track")].map((r) => r.querySelector(".t-bpm b").textContent));
    assert.deepEqual(bpm, ["120", "100", "140"]);
    assert.equal(await page.eval(() => T.visible("#empty")), false, "the blank-page hint is gone");
  });
  test("a song opened to be processed: asks export or separate, opens the export panel for it, and the list and the song playing stay as they were", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    const before = await titles(page);
    await page.eval(() => { window.__player.processSongs([T.file("solo.wav", { sec: 6 }), new File(["x"], "notes.txt")]); });
    await until(page, () => !document.querySelector("#confirm").hidden && document.querySelectorAll("#confirm .choice").length === 2, "the question is shown");
    const q = await page.eval(() => ({ text: document.querySelector("#confirmText").textContent, labels: [...document.querySelectorAll("#confirm .confirm-btns button:not([hidden])")].map((b) => b.textContent.trim()) }));
    assert.match(q.text, /这首歌/); assert.deepEqual(q.labels, ["导出", "分离并导出", "取消"]);
    await page.click("#confirm .choice");
    await until(page, () => document.querySelector("#exportSheet").classList.contains("open") && window.__player.exportPanel.ready, "the export panel has read the song", 15000);
    const s = await page.eval(() => ({ title: document.querySelector("#exTitle").textContent, tracks: window.__player.lib.tracks.map((t) => t.title), plain: !document.querySelector("#confirm .confirm-btns").classList.contains("stack") }));
    assert.equal(s.title, "solo"); assert.deepEqual(s.tracks, before, "the list is unchanged"); assert.deepEqual(await titles(page), before);
    await page.click("#exCancel");
    await ctx.sleep(400);
    assert.equal(await page.eval(() => document.querySelector("#confirm").hidden), true, "one song: nothing more is asked after closing");
  });
  test("several songs opened to be processed: one panel after another, asking before each next one; cancelling the first question opens nothing", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await page.eval(() => { window.__player.processSongs([T.file("one.wav", { sec: 6 }), T.file("two.wav", { sec: 6 })]); });
    await until(page, () => document.querySelectorAll("#confirm .choice").length === 2, "the question is shown");
    assert.match(await page.eval(() => document.querySelector("#confirmText").textContent), /2 首/);
    await page.click("#confirmNo"); await sleep(400);
    assert.equal(await page.eval(() => document.querySelector("#exportSheet").classList.contains("open")), false, "cancelled: no panel");
    await page.eval(() => { window.__player.processSongs([T.file("one.wav", { sec: 6 }), T.file("two.wav", { sec: 6 })]); });
    await until(page, () => document.querySelectorAll("#confirm .choice").length === 2, "the question is shown again");
    await page.click("#confirm .choice");
    await until(page, () => document.querySelector("#exportSheet").classList.contains("open") && window.__player.exportPanel.ready, "first song's panel", 15000);
    assert.equal(await page.eval(() => document.querySelector("#exTitle").textContent), "one");
    await page.click("#exCancel");
    await until(page, () => !document.querySelector("#confirm").hidden && !document.querySelector("#confirm").classList.contains("closing") && document.querySelectorAll("#confirm .choice").length === 0, "asks about the next song");
    assert.match(await page.eval(() => document.querySelector("#confirmText").textContent), /还有 1 首/);
    await sleep(250); await page.click("#confirmYes");
    await until(page, () => document.querySelector("#exportSheet").classList.contains("open") && window.__player.exportPanel.ready && document.querySelector("#exTitle").textContent === "two", "second song's panel", 15000);
    await page.click("#exCancel"); await sleep(400);
    assert.equal(await page.eval(() => document.querySelector("#confirm").hidden), true, "no songs left: nothing more is asked");
    assert.equal(await page.eval(() => window.__player.lib.tracks.length), 3, "the list still has its three songs");
  });
  test("files that are not music are ignored; a hint when none can be played", async ({ page, open }) => {
    await open();
    const r = await page.eval(async () => {
      const L = window.__player, txt = new File(["hello"], "notes.txt"), junk = new File(["x"], "._a120.wav");
      await L.loadFiles([txt, junk]);
      const none = { tracks: L.lib.tracks.length, status: document.querySelector("#status").textContent };
      await L.loadFiles([txt, T.file("a120.wav", { sec: 6 })]);
      return { none, mixed: L.lib.tracks.map((t) => t.title) };
    });
    assert.equal(r.none.tracks, 0); assert.match(r.none.status, /未找到可播放的歌曲/);
    assert.deepEqual(r.mixed, ["a120"]);
  });
  test("sort by BPM, reversed; the chosen sort is remembered", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx, { analyze: true });
    await page.click("#listBtn");                                                    // the sort button is in the full-screen list
    await until(page, () => document.body.classList.contains("list-mode") && T.visible("#sortBtn"), "in the full-screen list");
    await sleep(500);
    await page.click("#sortBtn");
    await until(page, () => T.visible("#sortMenu") && document.querySelectorAll("#sortOpts [data-sort], #sortOpts button").length > 0, "sort menu open");
    const opts = await page.eval(() => [...document.querySelectorAll("#sortOpts button")].map((b) => ({ key: b.dataset.sort || b.dataset.key || "", text: b.textContent.trim() })));
    assert.ok(opts.length >= 2, "the sort menu has several orders: " + JSON.stringify(opts));
    const i = opts.findIndex((o) => /BPM/i.test(o.text));
    assert.ok(i >= 0, "there is a BPM sort option");
    await page.click(`#sortOpts button:nth-of-type(${i + 1})`);
    await until(page, () => [...document.querySelectorAll("#list .track .t-title")].map((e) => e.textContent).join() === "b100,a120,c140", "list sorted by BPM, ascending");
    await page.eval(() => { const c = document.querySelector("#sortDesc"); c.checked = true; c.onchange(); });
    await until(page, () => [...document.querySelectorAll("#list .track .t-title")].map((e) => e.textContent).join() === "c140,a120,b100", "reversed");
    const s = await stored(page);
    assert.equal(s.sortBy, "bpm"); assert.equal(s.sortDesc, true);
  });
  test("search: only titles containing the text remain; all return when cleared", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await page.eval(() => { const s = document.querySelector("#search"); s.value = "b10"; s.oninput(); });
    await until(page, () => document.querySelectorAll("#list .track").length === 1, "only one row left");
    assert.deepEqual(await titles(page), ["b100"]);
    await page.eval(() => { const s = document.querySelector("#search"); s.value = "zzz"; s.oninput(); });
    await until(page, () => document.querySelectorAll("#list .track").length === 0 && T.visible("#noMatch"), "the no-match hint");
    await page.eval(() => { const s = document.querySelector("#search"); s.value = ""; s.oninput(); });
    await until(page, () => document.querySelectorAll("#list .track").length === 3, "all three rows back");
  });
  test("BPM range filter: only those in range remain", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    await page.eval(() => { const a = document.querySelector("#bpmMin"), b = document.querySelector("#bpmMax"); a.value = "110"; b.value = "130"; a.oninput(); });
    await until(page, () => document.querySelectorAll("#list .track").length === 1, "only the 120 song left");
    assert.deepEqual(await titles(page), ["a120"]);
    await page.eval(() => document.querySelector("#filterClear").onclick());
    await until(page, () => document.querySelectorAll("#list .track").length === 3, "filter cleared");
  });
  test("songs in folders: the list shows folders first, tapping one shows the songs inside", async ({ page, open, sleep }) => {
    await open();
    await page.eval(() => T.load([{ name: "x1.wav", sec: 6, path: "音乐/专辑甲/x1.wav" }, { name: "x2.wav", sec: 6, path: "音乐/专辑甲/x2.wav" }, { name: "y1.wav", sec: 6, path: "音乐/专辑乙/y1.wav" }, { name: "z.wav", sec: 6, path: "音乐/z.wav" }]));
    const top = await page.eval(() => ({ dirs: [...new Set(window.__player.lib.tracks.map((t) => t.dir))].sort(), rows: [...document.querySelectorAll("#list .track")].map((r) => ({ title: r.querySelector(".t-title").textContent, cls: r.className })), on: window.__player.settings.folders }));
    assert.equal(top.dirs.length, 3, "three different folders: " + JSON.stringify(top.dirs));
    assert.deepEqual(top.rows.map((r) => r.title), ["专辑乙", "专辑甲", "z"], "top level: the two folders first, then the song placed directly in it");
    await page.click(await row(page, "专辑甲"));
    const songs = () => [...document.querySelectorAll("#list .track:not(.folder) .t-title")].map((e) => e.textContent).join();
    await until(page, `(${songs})() === "x1,x2"`, "inside the folder: its two songs");
    assert.equal(await page.eval(() => document.querySelectorAll("#list .track.folder.up").length), 1, "a row at the top to go up a level");
    assert.match(await page.eval(() => window.__player.view.dir || ""), /专辑甲$/);
    await page.click("#list .track.folder.up");
    await until(page, `(${songs})() === "z"`, "back up a level");
  });
  test("analysis results are cached: reopening the page and loading the same songs needs no re-measuring", async (ctx) => {
    const { page, open } = ctx;
    await boot(ctx, { analyze: true });
    await open();
    const r = await page.eval(async (songs) => {
      await T.load(songs);
      const L = window.__player;
      await T.sleep(150);
      return L.lib.tracks.map((t) => ({ status: t.status, bpm: t.bpm }));
    }, SONGS);
    assert.deepEqual(r.map((t) => t.status), ["done", "done", "done"], "measured as soon as loaded (from the cache)");
    assert.deepEqual(r.map((t) => t.bpm), [120, 100, 140]);
  });
  test("start-up: the slim strip's folder button draws the same icon as the main one", async ({ page, open }) => {
    await open();
    const d = await page.eval(() => ({ mini: document.querySelector("#miniListIcon").getAttribute("d"), main: document.querySelector("#listIcon").getAttribute("d") }));
    assert.ok(d.mini && d.mini.length > 10, "the path is filled in at start-up");
    assert.equal(d.mini, d.main);
  });
  test("a row holding the keyboard focus keeps it when the list is redrawn (BPMs arriving)", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await page.eval(() => [...document.querySelectorAll("#list .track")].find((r) => r.querySelector(".t-title").textContent === "c140").focus());
    await page.eval(() => T.analyzed());
    await page.eval(() => T.sleep(600));
    const f = await page.eval(() => { const a = document.activeElement; return a && a.classList.contains("track") && a.isConnected ? a.querySelector(".t-title").textContent : null; });
    assert.equal(f, "c140", "the focus is on the same song's row");
  });
  test("a song without beats: the row and the top bar say that none was detected, not that it is still being measured", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { songs: [{ name: "flat.wav", sec: 12, lead: 100, toneAmp: 0 }, SONGS[0]] });      // lead = 100 s: the ticks never start, and without the tone the file is silent
    await page.eval(() => T.analyzed());
    const t = await page.eval(() => ({ bpm: T.track("flat").bpm, status: T.track("flat").status }));
    assert.ok(!t.bpm, "no BPM for silence: " + JSON.stringify(t));
    await page.eval(() => window.__player.playTrack(T.track("flat")));
    await until(page, () => /未检测到|没测出/.test(document.querySelector("#bpmBadge").textContent), "the top bar says not detected");
    const rowText = await page.eval(() => [...document.querySelectorAll("#list .track")].find((r) => r.querySelector(".t-title").textContent === "flat").getAttribute("aria-label"));
    assert.match(rowText, /未检测到|没测出/, "the row's spoken label says so too");
  });
};
