// playback: tapping songs, pause, previous / next, automatic change at the end, play modes, seeking, keyboard
import { assert, boot, play, state, speed, until, near, clickRow, stored, SONGS } from "./util.mjs";

const SHORT = [{ name: "s1.wav", bpm: 120, sec: 5 }, { name: "s2.wav", bpm: 100, sec: 5, tone: 330 }, { name: "s3.wav", bpm: 140, sec: 5, tone: 180 }];

export default (test) => {
  test("tapping a song in the list: it plays, the top bar shows it, its row lights up", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "b100");
    const s = await state(page);
    assert.equal(s.shown, "b100"); assert.equal(s.playLabel, "暂停"); assert.equal(s.paused, false);
    assert.match(s.time, /^0:0\d \/ 0:20$/);
    assert.deepEqual(await page.eval(() => [...document.querySelectorAll("#list .track.current .t-title")].map((e) => e.textContent)), ["b100"]);
    near(await speed(page, 1200), 1, 0.08, "plays at original tempo (one second per second)");
  });
  test("play button: the position stays put while paused, and playback continues on the next press", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await page.click("#play");
    await until(page, () => !window.__player.player.playing, "stopped");
    await sleep(400);                                                                 // pause fades out: wait until the sound has really stopped
    const a = await state(page); await sleep(500); const b = await state(page);
    assert.equal(a.playLabel, "播放"); assert.equal(a.paused, true);
    near(b.pos, a.pos, 0.02, "the position does not move while paused");
    await page.click("#play");
    await until(page, () => window.__player.player.playing, "continues");
    await sleep(600);
    assert.ok((await state(page)).pos > b.pos + 0.3, "the position moves on");
  });
  test("pressing play before tapping any song: starts from the first song in the list", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await page.click("#play");
    await until(page, () => window.__player.current && window.__player.player.playing, "playing");
    assert.equal((await state(page)).title, "a120");
  });
  test("next / previous; previous after more than three seconds returns to the start", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await page.click("#next");
    await until(page, () => window.__player.current.title === "b100" && window.__player.player.playing, "changed to the next");
    await page.click("#prev");
    await until(page, () => window.__player.current.title === "a120" && window.__player.player.playing, "back to the previous");
    await page.eval(() => window.__player.player.seek(8));
    await sleep(300);
    await page.click("#prev");
    await sleep(400);
    const s = await state(page);
    assert.equal(s.title, "a120", "still this song"); assert.ok(s.pos < 2, `back to the start (now ${s.pos.toFixed(2)} s)`);
  });
  test("list sorted by BPM, playing before the BPMs are measured: once they are, the next song is the next one in the list as it now reads", async (ctx) => {
    const { page } = ctx;
    await ctx.open();
    await page.eval(() => { const L = window.__player; L.settings.sortBy = "bpm"; L.settings.sortDesc = false; });
    // a120, b100, c140: nothing measured yet, so the list is still in file order. Started from the script in the same breath: three short songs are measured
    // within a moment, and a row that moves under the pointer is no tap
    await page.eval(async (s) => { await T.load(s); window.__player.playTrack(T.track("a120")); }, SONGS);
    await until(page, () => window.__player.current && window.__player.current.title === "a120" && window.__player.player.playing, "a120 playing", 15000);
    await page.eval(() => T.analyzed());
    await until(page, () => [...document.querySelectorAll("#list .track .t-title")].map((e) => e.textContent).join() === "b100,a120,c140", "the list re-sorted by BPM", 10000);
    await page.click("#next");
    await until(page, () => window.__player.current.title === "c140" && window.__player.player.playing, "after a120 (120 BPM) comes c140 (140), not b100, which now sits above it");
    await page.click("#prev");
    await until(page, () => window.__player.current.title === "a120" && window.__player.player.playing, "and before c140 is a120");
  });
  test("changes to the next song at the end; loop list: after the last song it returns to the first", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { songs: SHORT });
    assert.equal(await page.eval(() => window.__player.settings.mode), "loop");
    await play(page, "s2");
    await until(page, () => window.__player.current.title === "s3" && window.__player.player.playing, "s2 finished, changed to s3", 12000);
    await until(page, () => window.__player.current.title === "s1" && window.__player.player.playing, "s3 finished, back to s1", 12000);
  });
  test("play in order: stops after the last song", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { songs: SHORT });
    await page.eval(() => window.__player.setMode("order"));
    await play(page, "s3");
    await until(page, () => !window.__player.current && !window.__player.player.playing, "stopped at the end", 12000);
    assert.equal((await state(page)).playLabel, "播放");
    assert.equal(await page.eval(() => sessionStorage.getItem("prostretch-session")), null, "nothing is left to continue from: a reload would not start the last song again");
    assert.notEqual(await page.eval(() => navigator.mediaSession && navigator.mediaSession.playbackState), "playing", "the system's media controls are told it stopped");
  });
  test("repeat one: starts over at the end, does not change song", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { songs: SHORT });
    await page.eval(() => window.__player.setMode("one"));
    await play(page, "s2");
    await page.eval(() => window.__player.player.seek(4));
    await until(page, () => window.__player.player.position < 1.5 && window.__player.player.playing, "back to the start and playing on", 6000);
    assert.equal((await state(page)).title, "s2");
  });
  test("play mode button: each tap changes the mode, remembered; shuffle reaches every song", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    const seen = [await page.eval(() => window.__player.settings.mode)];
    for (let i = 0; i < 4; i++) { await page.click("#modeBtn"); seen.push(await page.eval(() => window.__player.settings.mode)); }
    assert.equal(new Set(seen.slice(0, 4)).size, 4, "the four modes are all different: " + seen.join(" → "));
    assert.equal(seen[4], seen[0], "four taps come back round");
    await page.eval(() => window.__player.setMode("shuffle"));
    assert.equal((await stored(page)).mode, "shuffle");
    const order = await page.eval(() => window.__player.order.slice().sort());
    assert.deepEqual(order, [0, 1, 2], "all three songs in the shuffled order");
  });
  test("notice at the top: without an icon it keeps no empty space for one; it shows, then goes away by itself", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    const read = () => page.eval(() => {
      const el = document.querySelector("#island"), box = el.getBoundingClientRect(), text = document.querySelector("#islandText").getBoundingClientRect();
      const svg = el.querySelector("svg");
      return { shown: el.classList.contains("show") && getComputedStyle(el).visibility === "visible", icon: getComputedStyle(svg).display !== "none", left: text.left - box.left, right: box.right - text.right,
        top: box.top, fromIsland: el.classList.contains("from-island") };
    });
    await page.eval(() => window.__player.islandToast("plain words"));
    await sleep(900);
    let s = await read();
    assert(s.shown, "the notice is out");
    assert(!s.icon, "no icon is drawn");
    near(s.left, s.right, 1, `the words are centred in the capsule (left ${s.left}, right ${s.right})`);
    assert(s.top >= 0, "inside the screen");
    assert(!s.fromIsland, "a browser window has no Dynamic Island: it slides down from the top edge");
    await page.eval(() => window.__player.islandToast("with an icon", "M4 12h12"));
    await sleep(300);
    s = await read();
    assert(s.icon && s.left > s.right + 20, "with an icon the words start after it");
    await until(page, () => getComputedStyle(document.querySelector("#island")).visibility === "hidden", "the notice went away by itself", 4000);
    assert((await page.eval(() => document.querySelector("#island").getBoundingClientRect().bottom)) <= 0, "it rests above the top edge");
  });
  test("tapping the progress bar: jumps to that position", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await play(page, "a120");
    const c = await page.center("#scrubber");
    await page.click({ x: c.x - c.w / 2 + c.w * 0.5, y: c.y });
    await sleep(350);
    near((await state(page)).pos, 10, 1.6, "tapped in the middle → about ten seconds");
    assert.equal((await state(page)).playing, true, "plays on after the jump");
  });
  test("keyboard: space pauses / plays, the left and right arrow keys change songs or seek without errors", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await page.eval(() => document.activeElement && document.activeElement.blur());
    await page.key("Space");
    await until(page, () => !window.__player.player.playing, "space pauses");
    await page.key("Space");
    await until(page, () => window.__player.player.playing, "space continues");
    await page.key("ArrowRight"); await page.key("ArrowLeft");
    assert.ok((await state(page)).title, "still playing a song");
  });
  test("tapping the spectrum also pauses / plays", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await page.click("#spectrum");
    await until(page, () => !window.__player.player.playing, "tap on the spectrum pauses");
    await page.click("#spectrum");
    await until(page, () => window.__player.player.playing, "another tap continues");
  });
  test("tapping another song while playing: changes at once, the old row no longer lit", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await play(page, "c140");
    assert.deepEqual(await page.eval(() => [...document.querySelectorAll("#list .track.current .t-title")].map((e) => e.textContent)), ["c140"]);
    assert.match((await state(page)).time, / \/ 0:16$/);
  });
  test("changing songs quickly in a row: ends on the last song tapped, no confusion", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await clickRow(page, "a120"); await clickRow(page, "b100"); await clickRow(page, "c140"); await clickRow(page, "b100");
    await until(page, () => window.__player.current && window.__player.current.title === "b100" && window.__player.player.playing && window.__player.player.position > 0.2, "playing the last song tapped", 15000);
    const s = await state(page);
    assert.equal(s.shown, "b100"); near(s.dur, 20, 0.2, "loaded with the length of b100");
  });
  test("sound card held by the system (another app's video): pressing play opens a new one and carries on from the same place", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await page.eval(() => window.__player.loop.seekTo(8));
    await page.eval(() => T.sleep(600));
    await page.click("#play");                                                          // pause
    const old = await page.eval(async () => {
      const c = window.__player.player.ctx; window.__oldCtx = c;
      await c.suspend(); c.resume = () => new Promise(() => {});                        // it never comes back
      Object.defineProperty(c, "state", { get: () => "interrupted" });
      return window.__player.player.position;
    });
    await page.click("#play");
    await until(page, () => { const p = window.__player.player; return p.ctx && p.ctx !== window.__oldCtx && p.ctx.state === "running" && p.playing && p.position > 8.3; }, "playing on a new sound card", 15000);
    const s = await state(page);
    assert.equal(s.title, "a120"); assert.ok(s.pos >= old - 0.5 && s.pos < old + 6, `carried on from ${old.toFixed(1)} s (now ${s.pos.toFixed(1)} s)`);      // the reload starts a block boundary before where it stopped
  });
  test("sound card stops while playing and will not resume: after a few seconds a new one is opened by itself", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await page.eval(() => window.__player.loop.seekTo(5));
    await page.eval(() => T.sleep(600));
    await page.eval(async () => { const c = window.__player.player.ctx; window.__oldCtx = c; c.resume = () => new Promise(() => {}); await c.suspend(); });
    await until(page, () => { const p = window.__player.player; return p.ctx && p.ctx !== window.__oldCtx && p.ctx.state === "running" && p.playing && p.position > 5.5; }, "playing on a new sound card", 20000);
    const s = await state(page);
    assert.equal(s.title, "a120"); assert.ok(s.pos > 5 && s.pos < 12, `carried on near where it stopped (now ${s.pos.toFixed(1)} s)`);
  });
  test("sound card says running but its clock stands still: after a few seconds a new one is opened by itself", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await page.eval(() => window.__player.loop.seekTo(5));
    await page.eval(() => T.sleep(600));
    await page.eval(async () => { const c = window.__player.player.ctx; window.__oldCtx = c; const at = c.currentTime; Object.defineProperty(c, "currentTime", { get: () => at }); });
    await until(page, () => { const p = window.__player.player; return p.ctx && p.ctx !== window.__oldCtx && p.ctx.state === "running" && p.playing && p.position > 5.5; }, "playing on a new sound card", 20000);
    const s = await state(page);
    assert.equal(s.title, "a120"); assert.ok(s.pos > 5 && s.pos < 16, `carried on near where it was (now ${s.pos.toFixed(1)} s)`);
  });
  test("playing in front but the position stands still: after a few seconds a new sound card is opened by itself", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await page.eval(() => window.__player.loop.seekTo(5));
    await page.eval(() => T.sleep(600));
    await page.eval(() => { const p = window.__player.player; window.__oldCtx = p.ctx; p.node.port.postMessage({ type: "pause" }); });      // the engine stops producing, the player still believes it plays
    await until(page, () => { const p = window.__player.player; return p.ctx && p.ctx !== window.__oldCtx && p.ctx.state === "running" && p.playing && p.position > 5.5; }, "playing on a new sound card", 20000);
    assert.equal((await state(page)).title, "a120");
  });
  test("scrolling waveform with the metronome on: the beat dots are drawn inside the canvas, below the bars", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    await page.eval(() => { const L = window.__player; L.settings.waveStyle = "scroll"; L.settings.metro = true; });
    await page.click("#list .track");
    await until(page, () => window.__player.player.playing && Array.from(window.__player.scope.marks).some(Boolean), "a beat was marked", 15000);
    await ctx.sleep(300);
    const r = await page.eval(() => {
      const c = document.querySelector("#spec"), g = c.getContext("2d"), dpr = c.width / c.clientWidth, rows = 12 * dpr;
      const d = g.getImageData(0, Math.round(c.height - rows), c.width, Math.round(rows)).data; let lit = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 40) lit++;
      return { lit, h: c.clientHeight };
    });
    assert.ok(r.lit > 8, `dots are visible in the strip under the bars (${r.lit} lit pixels, canvas ${r.h} px high)`);
  });
  test("two songs tapped while the sound card is still opening: the later one plays", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await page.eval(() => { const L = window.__player; L.playTrack(T.track("a120")); L.playTrack(T.track("b100")); });
    await until(page, () => { const L = window.__player; return L.player.playing && L.player.position > 0.3; }, "something plays", 15000);
    const s = await state(page);
    assert.equal(s.title, "b100"); assert.equal(s.shown, "b100");
    near(s.dur, 20, 0.1, "the length is the later song's");
  });
  test("right mouse button on the progress bar: no jump", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await page.click("#play");
    await until(page, () => !window.__player.player.playing, "paused");
    await sleep(400);                                                                // the last progress reports of the playback thread arrive
    const before = (await state(page)).pos, c = await page.center("#scrubber"), x = c.x + c.w * 0.3;
    await page.mouse("mousePressed", x, c.y, { button: "right", buttons: 2 });
    await sleep(60);
    await page.mouse("mouseReleased", x, c.y, { button: "right", buttons: 0 });
    await sleep(300);
    near((await state(page)).pos, before, 0.05, "the position did not move");
  });
  test("BPMs arriving while a song plays: the time in the top bar is not put back to zero", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await page.eval(() => window.__player.loop.seekTo(10));
    await sleep(300);
    await page.click("#play");
    await until(page, () => !window.__player.player.playing, "paused");
    await page.eval(() => T.analyzed());
    await sleep(500);
    assert.match((await state(page)).time, /^0:1\d \/ 0:20/, "still shows where the song is");
  });
  test("the silent element that carries the system's media keys really plays (a browser that refuses its format gives the page no media session), and stops with the song", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await page.eval(() => { window.__audios = []; const play = HTMLMediaElement.prototype.play; HTMLMediaElement.prototype.play = function () { if (!window.__audios.includes(this)) window.__audios.push(this); return play.call(this); }; });
    await play(page, "a120");
    await until(page, () => window.__audios.length === 1 && window.__audios[0].currentTime > 0.3, "the silent element is playing");
    const s = await page.eval(() => { const a = window.__audios[0]; return { error: a.error ? a.error.message : null, paused: a.paused, dur: a.duration, state: navigator.mediaSession.playbackState }; });
    assert.equal(s.error, null); assert.equal(s.paused, false); assert.ok(s.dur >= 600, "at least ten minutes long"); assert.equal(s.state, "playing");
    await page.click("#play");
    await until(page, () => window.__audios[0].paused && navigator.mediaSession.playbackState === "paused", "paused with the song");
    await page.click("#play");
    await until(page, () => !window.__audios[0].paused && window.__player.player.playing, "plays again with the song");
  });
  test("space after clicking with the mouse: play / pause, not another press of what was clicked (the song row, the mode button); after Tab it presses the focused control", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await play(page, "b100");                                                           // the focus is now on the row of b100
    await page.eval(() => window.__player.loop.seekTo(8)); await sleep(300);
    await page.key("Space");
    await until(page, () => !window.__player.player.playing, "space pauses");
    await page.key("Space");
    await until(page, () => window.__player.player.playing, "space plays on");
    let s = await state(page);
    assert.equal(s.title, "b100"); assert.ok(s.pos > 7, "from where it was, not from the start (" + s.pos.toFixed(1) + " s)");
    const mode = (await page.eval(() => window.__player.settings.mode));
    await page.click("#modeBtn");
    const after = (await page.eval(() => window.__player.settings.mode));
    assert.notEqual(after, mode, "the click changed the play mode");
    await page.key("Space");
    await until(page, () => !window.__player.player.playing, "space pauses with the mode button focused");
    assert.equal((await page.eval(() => window.__player.settings.mode)), after, "and the mode stays");
    // keyboard navigation: Tab, then space presses the focused control
    await page.eval(() => document.querySelector("#modeBtn").focus());
    await page.key("Tab"); await page.key("Tab", { modifiers: 8 });                     // away and back (Shift+Tab): keyboard navigation is on
    const focused = await page.eval(() => document.activeElement.id);
    await page.key("Space"); await sleep(200);
    if (focused === "modeBtn") assert.notEqual((await page.eval(() => window.__player.settings.mode)), after, "space pressed the focused mode button");
    assert.equal(await page.eval(() => document.documentElement.classList.contains("tabbing")), true);
  });
};
