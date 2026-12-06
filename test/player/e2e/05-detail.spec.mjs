// the detail view (opened from the top bar) and the A-B loop
import { assert, boot, play, state, until, near, SONGS } from "./util.mjs";

const loop = (page) => page.eval(() => window.__player.loop.state);
async function openDetail(page) { await page.click("#nowBar"); await until(page, () => document.body.classList.contains("detail-mode") && !document.body.classList.contains("detail-closing"), "detail view open"); }

export default (test) => {
  test("tapping the top bar: opens the detail view, another tap closes it; no effect when no song is playing", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await page.click("#nowBar"); await sleep(300);
    assert.equal(await page.eval(() => document.body.classList.contains("detail-mode")), false, "no song: does not open");
    await play(page, "a120");
    await openDetail(page);
    assert.ok(await page.eval(() => T.visible("#dtWave") && T.visible("#dtA") && T.visible("#miniSpeed")), "fine waveform, A/B buttons and the mini tempo bar are all there");
    await page.click("#nowBar");
    await until(page, () => !document.body.classList.contains("detail-mode"), "closed");
  });
  test("setting A and B and turning the loop on: reaching B returns to A", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx, { analyze: true });
    await play(page, "a120");
    await openDetail(page);
    await page.eval(() => window.__player.loop.seekTo(4)); await sleep(250);
    await page.click("#dtA");
    await page.eval(() => window.__player.loop.seekTo(6)); await sleep(250);
    await page.click("#dtB");
    let l = await loop(page);
    near(l.a, 4, 0.6, "A point"); near(l.b, 6, 0.6, "B point");
    if (!l.on) await page.click("#dtLoop");
    await until(page, () => window.__player.loop.state.on, "loop on");
    l = await loop(page);
    assert.equal(await page.eval(() => document.querySelector("#dtLoop").getAttribute("aria-pressed")), "true");
    // after two or more rounds: the position always stays between A and B
    const seen = await page.eval(async (l) => { const out = []; for (let i = 0; i < 45; i++) { out.push(window.__player.player.position); await T.sleep(100); } return out; }, l);
    assert.ok(seen.every((p) => p >= l.a - 0.25 && p <= l.b + 0.35), `the position stayed within the loop (${Math.min(...seen).toFixed(2)} – ${Math.max(...seen).toFixed(2)}, loop ${l.a.toFixed(2)} – ${l.b.toFixed(2)})`);
    assert.ok(seen.some((p, i) => i > 0 && p < seen[i - 1] - 0.5), "saw the jump back to A");
    await page.click("#dtLoop");
    await until(page, () => !window.__player.loop.state.on, "loop off");
    await until(page, (b) => window.__player.player.position > b + 0.4, "played past B after turning it off", 6000, l.b);
  });
  test("saving a loop: it appears in the list, survives a reload, one tap applies it", async (ctx) => {
    const { page, open, sleep } = ctx;
    await boot(ctx, { analyze: true });
    await play(page, "a120");
    await openDetail(page);
    await page.eval(() => { const L = window.__player.loop; L.seekTo(2); }); await sleep(200);
    await page.click("#dtA");
    await page.eval(() => window.__player.loop.seekTo(6)); await sleep(200);
    await page.click("#dtB");
    await page.click("#dtSave");
    await until(page, () => window.__player.loop.state.saved.length === 1 && document.querySelectorAll("#dtList > *").length >= 1, "one saved");
    const saved = (await loop(page)).saved[0];
    await open();
    await page.eval((s) => T.load(s), SONGS);
    await play(page, "a120");
    const again = await loop(page);
    assert.equal(again.saved.length, 1, "the saved loop survives a reload");
    near(again.saved[0].a, saved.a, 1e-6, "same in point"); near(again.saved[0].b, saved.b, 1e-6, "same out point");
    assert.equal((await loop(page)).on, false, "after a reload the loop does not turn itself on");
    await openDetail(page);
    await page.click("#dtList > *");
    await until(page, () => { const s = window.__player.loop.state; return s.a != null && s.b != null; }, "tapping the saved one: A and B set");
  });
  test("loop halve / double / clear", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    await play(page, "a120");
    await openDetail(page);
    await page.eval(() => window.__player.loop.put([{ a: 4, b: 8 }]));
    await page.click("#dtList > *");
    await until(page, () => window.__player.loop.state.b != null, "4 – 8 applied");
    await page.click("#dtHalf");
    near((await loop(page)).b - (await loop(page)).a, 2, 0.05, "halved = 2 s");
    await page.click("#dtDouble"); await page.click("#dtDouble");
    near((await loop(page)).b - (await loop(page)).a, 8, 0.05, "doubled twice = 8 s");
    await page.click("#dtClear");
    const l = await loop(page);
    assert.equal(l.a, null); assert.equal(l.b, null); assert.equal(l.on, false);
  });
  test("loop length in beats: half a beat reads ½ (not a time signature), whole beats as numbers, in English too", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true, lang: "en" });
    await play(page, "a120");
    await openDetail(page);
    const label = async (a, b) => {
      await page.eval((a, b) => window.__player.loop.put([{ a, b }]), a, b);
      await page.click("#dtList > *");
      await until(page, (a) => window.__player.loop.state.a != null && Math.abs(window.__player.loop.state.a - a) < 0.01, "loop applied", 8000, a);
      return page.eval(() => document.querySelector("#dtLoopVal").textContent.trim());
    };
    assert.equal(await label(4, 4.25), "½ beat", "0.25 s at 120 BPM");
    assert.equal(await label(6, 6.5), "1 beat");
    assert.equal(await label(8, 10), "4 beats");
    assert.equal(await label(4, 4.375), "0.75 beats", "three quarters of a beat: the number as it is");
  });
  test("the mini tempo bar in the detail view and the knob have the same value", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await openDetail(page);
    await page.eval(() => window.__player.loop.speedKnob.set(1.25));
    assert.match(await page.eval(() => document.querySelector("#miniSpeed").textContent), /×1\.25/);
    near((await state(page)).tempo, 1.25, 1e-6, "the engine's tempo");
  });
  test("changing songs clears the loop, it is not carried to the next song", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    await play(page, "a120");
    await page.eval(() => { const L = window.__player.loop; L.put([{ a: 3, b: 5 }]); });
    await openDetail(page);
    await page.click("#dtList > *");
    await until(page, () => window.__player.loop.state.b != null, "loop set");
    await page.eval(() => window.__player.playTrack(T.track("b100")));
    await until(page, () => window.__player.current.title === "b100" && window.__player.player.playing, "changed to b100");
    const l = await loop(page);
    assert.equal(l.on, false); assert.equal(l.a, null); assert.deepEqual(l.saved, [], "b100 has no saved loops");
  });
  test("the mini tempo and pitch bars tell screen readers their value and range", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await openDetail(page);
    await page.eval(() => { const L = window.__player.loop; L.speedKnob.set(1.25); L.pitchKnob.set(-2); });
    const a = await page.eval(() => Object.fromEntries(["miniSpeed", "miniPitch"].map((id) => [id, ["aria-valuenow", "aria-valuemin", "aria-valuemax"].map((k) => Number(document.querySelector("#" + id).getAttribute(k)))])));
    near(a.miniSpeed[0], 1.25, 1e-6, "tempo now"); assert.ok(a.miniSpeed[1] < 1.25 && a.miniSpeed[2] > 1.25, "tempo range " + a.miniSpeed);
    assert.equal(a.miniPitch[0], -2); assert.ok(a.miniPitch[1] <= -12 && a.miniPitch[2] >= 12, "pitch range " + a.miniPitch);
  });
};
