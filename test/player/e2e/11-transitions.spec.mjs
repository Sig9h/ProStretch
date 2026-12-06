// the edges of changing songs: pre-decoding the next near the end, changing songs by hand at the very end, unplayable files, switching to a new batch
import { assert, boot, play, state, until, near } from "./util.mjs";

const SHORT = [{ name: "s1.wav", bpm: 120, sec: 8 }, { name: "s2.wav", bpm: 100, sec: 8, tone: 330 }, { name: "s3.wav", bpm: 140, sec: 8, tone: 180 }];

export default (test) => {
  test("pre-decodes the next song near the end; changing to it uses that copy, which is not kept afterwards", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { songs: SHORT });
    await play(page, "s1");
    // at least 4 s after a song starts and with under 30 s left (these songs are only 8 s long): pre-decoding of the next starts
    await until(page, () => window.__player.prefetch && window.__player.prefetch.track.title === "s2", "pre-decoding s2", 9000);
    await until(page, () => window.__player.current.title === "s2" && window.__player.player.playing, "changed to s2 by itself", 9000);
    assert.ok(await page.eval(() => !window.__player.prefetch || window.__player.prefetch.track.title !== "s2"), "the pre-decoded copy was handed over after the change");
    near((await state(page)).dur, 8, 0.1, "loaded s2");
  });
  test("next song pre-decoded, but another song tapped: the tapped one plays", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { songs: SHORT });
    await play(page, "s1");
    await until(page, () => window.__player.prefetch && window.__player.prefetch.track.title === "s2", "pre-decoded s2", 9000);
    await play(page, "s3");
    assert.equal((await state(page)).shown, "s3");
    assert.ok(await page.eval(() => !window.__player.prefetch || window.__player.prefetch.track.title !== "s2"), "the unused copy was released");
  });
  test("shuffle: the song pre-decoded is the one that really plays next", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { songs: SHORT });
    await page.eval(() => window.__player.setMode("shuffle"));
    await play(page, "s2");
    const next = await page.eval(() => { const L = window.__player, o = L.order, i = o.indexOf(L.current.id); return L.lib.tracks[o[(i + 1) % o.length]].title; });
    await until(page, () => !!window.__player.prefetch, "pre-decoding started", 9000);
    assert.equal(await page.eval(() => window.__player.prefetch.track.title), next);
    await until(page, (n) => window.__player.current.title === n && window.__player.player.playing, "and it is the one changed to at the end", 9000, next);
  });
  test("tapping next by hand just as a song ends: changes only once, no song skipped", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx, { songs: SHORT });
    await play(page, "s1");
    await page.eval(() => window.__player.loop.seekTo(7.75));
    await sleep(120);
    await page.click("#next");                                                       // by now the song itself is nearly finished too
    await sleep(1500);
    const s = await state(page);
    assert.equal(s.title, "s2", "on s2 (not s3)"); assert.equal(s.playing, true);
  });
  test("tapping another song in the list just as a song ends: the tapped one plays in the end", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx, { songs: SHORT });
    await play(page, "s1");
    await page.eval(() => window.__player.loop.seekTo(7.8));
    await sleep(100);
    await play(page, "s3");
    await sleep(1200);
    assert.equal((await state(page)).title, "s3");
  });
  test("unplayable files: a notice, marked, skips to the next song by itself", async ({ page, open }) => {
    await open();
    await page.eval(async () => {
      const bad = new File([new Uint8Array(4000).fill(7)], "bad.wav", { type: "audio/wav", lastModified: 1700000000000 });
      await window.__player.loadFiles([bad, T.file("good.wav", { sec: 8 })]);
      await T.until(() => window.__player.lib.tracks.length === 2, 8000, "list loaded");
    });
    await page.click("#list .track");
    await until(page, () => /无法播放/.test(document.querySelector("#status").textContent), "notice that it cannot play", 10000);
    await until(page, () => window.__player.current && window.__player.current.title === "good" && window.__player.player.playing, "skipped by itself to the next playable song", 10000);
    assert.equal(await page.eval(() => window.__player.lib.tracks.find((t) => t.title === "bad").unplayable), true);
  }, { allowErrors: [/decod|EncodingError|Unable/i] });
  test("loading a new batch of songs while playing: the old one stops, the top bar clears, the new list plays", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { songs: SHORT });
    await play(page, "s2");
    await page.eval(() => T.load([{ name: "n1.wav", sec: 8 }, { name: "n2.wav", sec: 8, bpm: 90 }]));
    const s = await state(page);
    assert.equal(s.title, null); assert.equal(s.playing, false); assert.notEqual(s.shown, "s2");
    await play(page, "n2");
    assert.equal((await state(page)).shown, "n2");
  });
  test("changing songs while paused (tapping next): changes and starts playing", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { songs: SHORT });
    await play(page, "s1");
    await page.click("#play");
    await until(page, () => !window.__player.player.playing, "paused");
    await page.click("#next");
    await until(page, () => window.__player.current.title === "s2" && window.__player.player.playing, "changed to s2 and playing", 10000);
  });
};
