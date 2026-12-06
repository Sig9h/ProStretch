// reloading after the system reclaimed the page: remembers which song was playing and where. Settings are remembered too
import { assert, boot, play, state, until, near, stored, SONGS } from "./util.mjs";

export default (test) => {
  test("reloading the page and loading the same songs: play continues from the song and position just before", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await play(page, "b100");
    await page.eval(() => window.__player.loop.seekTo(9));
    await sleep(600);
    await page.click("#play");                                                       // recorded once on pause
    await until(page, () => !window.__player.player.playing, "paused");
    const saved = await page.eval(() => JSON.parse(sessionStorage.getItem("prostretch-session")));
    assert.ok(saved && saved.pos > 8, "position recorded: " + JSON.stringify(saved));
    await page.reload();                                                             // refreshing the same tab: sessionStorage is still there (like the web process restarting in the app)
    await page.waitFor(() => !!window.__player, { what: "player start-up" });
    await page.eval(async (songs) => { await import("/test/player/e2e/in-page.js"); window.__player.mute(true); await T.load(songs); }, SONGS);
    assert.equal((await state(page)).title, null, "loading the list does not start playing by itself");
    await page.click("#play");
    await until(page, () => window.__player.current && window.__player.current.title === "b100" && window.__player.player.playing, "b100 continues", 15000);
    await sleep(300);
    const s = await state(page);
    assert.ok(s.pos > 8 && s.pos < 12, `continues from the recorded position (now ${s.pos.toFixed(2)} s)`);
  });
  test("a new page (not a reload): does not remember what was playing, play starts from the first song", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "c140");
    await page.eval(() => sessionStorage.clear());                                   // a new page = no such record
    await ctx.open();
    await page.eval((s) => T.load(s), SONGS);
    await page.click("#play");
    await until(page, () => window.__player.current && window.__player.player.playing, "playing", 15000);
    assert.equal((await state(page)).title, "a120");
  });
  test("corrupt stored settings do not stop the page opening: bad entries go back to defaults, good ones are kept", async ({ page, open }) => {
    await page.goto("/player/theme-boot.js");
    await page.eval(() => localStorage.setItem("prostretch-settings", JSON.stringify({ lang: "zh", speed: "very fast", pitch: 999, targetBpm: -5, mode: "nonsense", eq: "x", sync: true, metroVol: 0.3 })));
    await open("", { lang: "" });
    const s = await page.eval(() => ({ ...window.__player.settings }));
    assert.equal(s.speed, 1, "a speed that is not a number → 1"); assert.ok(Math.abs(s.pitch) <= 24, "pitch clamped back into range"); assert.ok(s.targetBpm >= 30, "target BPM clamped back into range");
    assert.ok(["order", "loop", "one", "shuffle"].includes(s.mode), "play mode back to a valid one"); assert.equal(s.eq.length, 5);
    assert.equal(s.sync, true); assert.equal(s.metroVol, 0.3, "good entries kept");
  });
  test("other storage corrupt too (not JSON): still opens", async ({ page, open }) => {
    await page.goto("/player/theme-boot.js");
    await page.eval(() => { for (const k of ["prostretch-settings", "prostretch-beat-offsets", "prostretch-bpm-fix", "prostretch-grid-pins", "prostretch-loops", "prostretch-user-at"]) localStorage.setItem(k, "{not json"); sessionStorage.setItem("prostretch-session", "nor this"); });
    await open("", { lang: "" });
    await page.eval((s) => T.load(s), SONGS);
    await page.click("#play");
    await until(page, () => window.__player.current && window.__player.player.playing, "plays as usual", 15000);
  });
};
