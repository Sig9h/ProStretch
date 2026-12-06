// each song's own settings (long-press a row in the list): edit BPM, edit beats; remembered, not affecting other songs
import { assert, boot, play, state, until, near, row, settled, SONGS } from "./util.mjs";

/** long-press a row in the list and wait for the menu */
export async function openRowMenu(page, title) {
  const sel = await row(page, title);
  await settled(page, sel);
  await page.longPress(sel, 750);
  await until(page, () => document.querySelector("#rowMenu").classList.contains("open"), "the long-press menu pops up");
}
const closeRowMenu = async (page) => { await page.click({ x: 8, y: 8 }); await until(page, () => !document.querySelector("#rowMenu").classList.contains("open"), "menu closed"); };
const bpmOf = (page, title) => page.eval((t) => ({ bpm: T.track(t).bpm, from: T.track(t).bpmFrom, row: [...document.querySelectorAll("#list .track")].find((r) => r.querySelector(".t-title").textContent === t).querySelector(".t-bpm b").textContent }), title);

export default (test) => {
  test("long-press menu: the title is this song, showing the current BPM and meter", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    await openRowMenu(page, "b100");
    const m = await page.eval(() => ({ title: document.querySelector("#rmTitle").textContent, bpm: document.querySelector("#rmBpmNow").textContent, beat: document.querySelector("#rmBeatNow").textContent, exp: T.visible("#rmExport"), stems: T.visible("#rmStems") }));
    assert.equal(m.title, "b100"); assert.equal(m.bpm, "100"); assert.match(m.beat, /^4\/4/); assert.ok(m.exp, "has export"); assert.ok(m.stems, "has stem separation");
    await closeRowMenu(page);
  });
  test("fine-tuning BPM: halve, double, round, ± 0.1; only applied once the menu closes, and the number in the list follows", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    await openRowMenu(page, "a120");
    await page.click("#rmBpm");
    await until(page, () => T.visible("#rmTune"), "the fine-tune page");
    await page.click("#rmHalf");
    assert.equal(await page.eval(() => document.querySelector("#rmValue").value), "60");
    assert.equal((await bpmOf(page, "a120")).bpm, 120, "menu still open: the song itself is unchanged");
    await page.click("#rmDouble"); await page.click("#rmUp"); await page.click("#rmUp"); await page.click("#rmUp1");
    assert.equal(await page.eval(() => document.querySelector("#rmValue").value), "121.2");
    await page.click("#rmRound");
    assert.equal(await page.eval(() => document.querySelector("#rmValue").value), "121");
    await closeRowMenu(page);
    const b = await bpmOf(page, "a120");
    assert.equal(b.bpm, 121); assert.equal(b.from, "manual"); assert.equal(b.row, "121");
    assert.equal((await bpmOf(page, "b100")).bpm, 100, "other songs unaffected");
  });
  test("typing a BPM directly; restoring the detected value", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    await openRowMenu(page, "c140");
    await page.click("#rmBpm");
    await page.eval(() => { const i = document.querySelector("#rmValue"); i.value = "70"; i.onchange(); });
    await closeRowMenu(page);
    assert.equal((await bpmOf(page, "c140")).bpm, 70);
    await openRowMenu(page, "c140");
    await page.click("#rmBpm");
    assert.equal(await page.eval(() => document.querySelector("#rmReset").disabled), false, "changed: can be restored");
    await page.click("#rmReset");
    await closeRowMenu(page);
    const b = await bpmOf(page, "c140");
    assert.equal(b.bpm, 140); assert.equal(b.from, "auto");
  });
  test("a BPM set by hand survives a reload, and clearing the analysis cache does not lose it", async (ctx) => {
    const { page, open } = ctx;
    await boot(ctx, { analyze: true });
    await openRowMenu(page, "a120");
    await page.click("#rmBpm"); await page.click("#rmHalf");
    await closeRowMenu(page);
    await open();
    await page.eval((s) => T.load(s), SONGS); await page.eval(() => T.analyzed());
    assert.equal((await bpmOf(page, "a120")).bpm, 60, "still the hand-set value after a reload");
    assert.deepEqual(Object.values(await page.eval(() => JSON.parse(localStorage.getItem("prostretch-bpm-fix")))), [60]);
  });
  test("with sync on: changing the BPM of the song playing changes the tempo once the menu closes", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    await page.eval(() => { const L = window.__player; L.settings.sync = true; L.settings.targetBpm = 120; });
    await play(page, "a120");
    near((await state(page)).tempo, 1, 1e-3, "120 → 120");
    await openRowMenu(page, "a120");
    await page.click("#rmBpm");
    await page.eval(() => { const i = document.querySelector("#rmValue"); i.value = "100"; i.onchange(); });
    near((await state(page)).tempo, 1, 1e-3, "menu open: tempo unchanged for now");
    await closeRowMenu(page);
    await until(page, () => Math.abs(window.__player.player.params.tempo - 1.2) < 1e-3, "menu closed: 100 → 120 = 1.2×");
  });
  test("adjusting the meter: set to 3/4, shown in the menu and on the BPM mark, survives a reload", async (ctx) => {
    const { page, open } = ctx;
    await boot(ctx, { analyze: true });
    await play(page, "a120");
    await openRowMenu(page, "a120");
    await page.click("#rmBeatBtn");
    await until(page, () => T.visible("#rmBeat"), "the meter page");
    assert.equal(await page.eval(() => document.querySelector("#meterValue").textContent.trim()), "4/4");
    await page.click("#meterDown");
    await until(page, () => document.querySelector("#meterValue").textContent.trim() === "3/4", "became 3/4");
    await closeRowMenu(page);
    assert.match(await page.eval(() => document.querySelector("#bpmBadge").textContent), /3\/4/);
    await open();
    await page.eval((s) => T.load(s), SONGS); await page.eval(() => T.analyzed());
    await until(page, () => !document.querySelector("#listHead").classList.contains("shown"), "list header collapsed");
    await openRowMenu(page, "a120");
    assert.match(await page.eval(() => document.querySelector("#rmBeatNow").textContent), /^3\/4/);
  });
  test("opening the export panel from the menu", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    await openRowMenu(page, "b100");
    await page.click("#rmExport");
    await until(page, () => document.querySelector("#exportSheet").classList.contains("open") && document.querySelector("#exTitle").textContent === "b100", "export panel open, for this song");
    assert.equal(await page.eval(() => document.querySelector("#rowMenu").classList.contains("open")), false, "menu closed");
  });
  test("beat offset bar: ±500 ms, and ±1000 ms for a song under 60 BPM (half a beat is longer than half a second there)", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    const reach = () => page.eval(() => [document.querySelector("#metroOffset").getAttribute("aria-valuemin"), document.querySelector("#metroOffset").getAttribute("aria-valuemax")]);
    await openRowMenu(page, "b100");
    await page.click("#rmBeatBtn");
    await until(page, () => !document.querySelector("#rmBeat").hidden, "the beat page");
    assert.deepEqual(await reach(), ["-500", "500"]);
    await closeRowMenu(page);
    await openRowMenu(page, "c140");
    await page.click("#rmBpm");
    await page.eval(() => { const i = document.querySelector("#rmValue"); i.value = "50"; i.onchange(); });
    await closeRowMenu(page);
    assert.equal((await bpmOf(page, "c140")).bpm, 50);
    await openRowMenu(page, "c140");
    await page.click("#rmBeatBtn");
    await until(page, () => !document.querySelector("#rmBeat").hidden, "the beat page");
    assert.deepEqual(await reach(), ["-1000", "1000"]);
    await closeRowMenu(page);
  });
};
