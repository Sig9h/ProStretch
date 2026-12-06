// the export panel: preview, select a section, export as WAV (correct length and format)
import { assert, boot, until, near, play } from "./util.mjs";

async function openExport(page, title) {
  await page.eval((t) => window.__player.openExport(T.track(t)), title);
  await until(page, () => document.querySelector("#exportSheet").classList.contains("open") && window.__player.exportPanel.ready && !document.querySelector("#exGo").disabled, "export panel ready", 15000);
}
/** tap "Export WAV", wait for the export to finish, return the file's info (no real download during tests: the file stays in window.__playerLastExport) */
async function run(page) {
  await page.eval(() => { window.__playerLastExport = null; });
  await page.click("#exGo");
  await until(page, () => !!window.__playerLastExport && !window.__player.exportPanel.busy, "export finished", 60000);
  return page.eval(async () => ({ name: window.__playerLastExport.name, ...(await T.wavInfo(window.__playerLastExport.blob)), note: document.querySelector("#exNote").textContent }));
}

export default (test) => {
  test("opening the export panel: title, length and waveform are there; the parameters start equal to the current playback parameters", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await page.eval(() => { const L = window.__player.loop; L.speedKnob.set(1.25); L.pitchKnob.set(-2); });
    await openExport(page, "a120");
    await until(page, () => !!window.__player.exportPanel.peaks, "waveform drawn (a song not played yet is read on the spot)");
    const s = await page.eval(() => { const ex = window.__player.exportPanel; return { title: document.querySelector("#exTitle").textContent, info: document.querySelector("#exInfo").textContent, p: ex.params, len: document.querySelector("#exLen").textContent, peaks: !!ex.peaks, dur: ex.duration }; });
    assert.equal(s.title, "a120"); assert.match(s.info, /0:20/); near(s.dur, 20, 0.05, "length");
    near(s.p.tempo, 1.25, 1e-6, "tempo follows the knob"); assert.equal(s.p.pitchSemitones, -2);
    assert.match(s.len, /0:16/, "the export length is computed after the tempo change (20 ÷ 1.25 = 16 s)");
    assert.ok(s.peaks, "has a waveform");
  });
  test("the export panel opens on exactly what is playing: a tempo between the knob's steps, the formant shift, and the equaliser in its 10-band mode", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    const play = await page.eval(async () => {
      const { engineParams, eqSpec } = await import("/player/core.js"), s = window.__player.settings;
      Object.assign(s, { speed: 1.37, formantOn: true, formant: 3, eqOn: true, eqMode: "full", eqFull: [0, 2, 0, -3, 0, 0, 4, 0, 0, 1] });
      return { tempo: engineParams(null, s).tempo, eq: eqSpec(s) };
    });
    near(play.tempo, 1.37, 1e-9, "what plays");
    await openExport(page, "a120");
    const ex = await page.eval(() => { const e = window.__player.exportPanel; return { p: e.params, eq: e.eqState, full: document.querySelector("#exEqBands").classList.contains("full") }; });
    near(ex.p.tempo, 1.37, 1e-6, "the tempo is the playing one, not rounded to a step of the panel's knob");      // (through the knob's curved scale and back: equal to 7 digits)
    assert.equal(ex.p.formantSt, 3, "formant shift carried over"); assert.equal(ex.p.formantEnabled, true);
    assert.deepEqual([...ex.eq.gains], play.eq.gains, "the equaliser's gains are the playing ones");
    assert.deepEqual([...ex.eq.freqs], [...play.eq.freqs], "on the same ten bands"); assert.equal(ex.eq.q, play.eq.q);
    assert.equal(ex.full, true, "and the panel shows the 10-band layout");
  });
  test("export at original tempo: 24-bit stereo WAV, the same length as the original", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openExport(page, "c140");
    const f = await run(page);
    assert.equal(f.channels, 2); assert.equal(f.bits, 24);
    near(f.frames / f.rate, 16, 0.02, "length (s)");
    assert.equal(f.bytes, 44 + f.frames * 6, "the file size matches what the header says");
    assert.match(f.name, /^c140 \(×1\.00\)\.wav$/);
    assert.match(f.note, /导出完成/);
  });
  test("export with tempo and pitch changed: ×0.8 and down 3 semitones, 1.25 times the original length", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openExport(page, "a120");
    await page.eval(() => { const ex = window.__player.exportPanel; ex.speed.set(Math.log2(0.8)); ex.pitch.set(-3); });
    const f = await run(page);
    near(f.frames / f.rate, 25, 0.03, "20 ÷ 0.8 = 25 s");
    assert.match(f.name, /×0\.80 -3st/);
  });
  test("exporting only the selected section: dragging the handles at both ends", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openExport(page, "a120");
    const c = await page.center("#exRange");
    await page.drag({ x: c.x - c.w / 2 + 2, y: c.y }, c.w * 0.25, 0);                // drag the left handle to 25%
    await page.drag({ x: c.x + c.w / 2 - 2, y: c.y }, -c.w * 0.25, 0);               // drag the right handle to 75%
    const sel = await page.eval(() => ({ a: window.__player.exportPanel.a, b: window.__player.exportPanel.b }));
    near(sel.a, 0.25, 0.03, "in point"); near(sel.b, 0.75, 0.03, "out point");
    const f = await run(page);
    near(f.frames / f.rate, (sel.b - sel.a) * 20, 0.05, "only the selected section");
  });
  test("preview: the song playing stops first, the preview's progress moves; another tap stops it", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "b100");
    await openExport(page, "a120");
    await page.click("#exPreview");
    await until(page, () => { const ex = window.__player.exportPanel; return ex.pv && ex.pv.playing && ex.cursor > 0.01; }, "preview playing", 15000);
    assert.equal(await page.eval(() => window.__player.player.playing), false, "the main player stopped");
    await page.click("#exPreview");
    await until(page, () => !window.__player.exportPanel.pv.playing, "preview stopped");
  });
  test("exporting with the equaliser on and adjusted works; reset all to defaults", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openExport(page, "a120");
    await page.eval(() => { const ex = window.__player.exportPanel, c = document.querySelector("#exEqOn"); c.checked = true; c.onchange(); ex.eq.set([6, 0, -6, 0, 3]); ex.speed.set(0.3); });
    const f = await run(page);
    assert.ok(f.frames > 0);
    await page.click("#exReset");
    const s = await page.eval(() => { const ex = window.__player.exportPanel; return { p: ex.params, eq: ex.eqState, a: ex.a, b: ex.b }; });
    near(s.p.tempo, 1, 1e-6, "tempo back to 1"); assert.equal(s.eq.on, false); assert.deepEqual(s.eq.gains, [0, 0, 0, 0, 0]); assert.equal(s.a, 0); assert.equal(s.b, 1);
  });
  test("cancel: the panel closes and the audio data is released; opening another song starts fresh", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openExport(page, "a120");
    await page.click("#exCancel");
    await until(page, () => !document.querySelector("#exportSheet").classList.contains("open"), "panel closed");
    assert.equal(await page.eval(() => window.__player.exportPanel.ready), false, "data released");
    await openExport(page, "c140");
    near(await page.eval(() => window.__player.exportPanel.duration), 16, 0.05, "it is c140");
  });
  test("keyboard focus: goes into the panel when it opens and back to where it was when it closes; while exporting, the parameters and the selection are locked", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await page.eval(() => document.querySelector("#play").focus());
    await openExport(page, "a120");
    const at = await page.eval(() => { const a = document.activeElement; return { inside: document.querySelector("#exportSheet").contains(a), where: a ? a.tagName + "#" + a.id : "" }; });
    assert.ok(at.inside, "the focus is inside the panel (it is on " + at.where + ")");
    const during = await page.eval(() => { window.__playerLastExport = null; document.querySelector("#exGo").click(); return { busy: window.__player.exportPanel.busy, inert: [...document.querySelectorAll("#exportSheet .ex-params, #exportSheet .ex-range")].every((e) => e.inert), reset: document.querySelector("#exReset").disabled }; });
    assert.deepEqual(during, { busy: true, inert: true, reset: true }, "locked while the file is written");
    await until(page, () => !!window.__playerLastExport && !window.__player.exportPanel.busy, "export finished", 60000);
    assert.ok(await page.eval(() => [...document.querySelectorAll("#exportSheet .ex-params, #exportSheet .ex-range")].every((e) => !e.inert) && !document.querySelector("#exReset").disabled), "unlocked afterwards");
    await page.click("#exCancel");
    await until(page, () => !document.querySelector("#exportSheet").classList.contains("open"), "closed");
    assert.equal(await page.eval(() => document.activeElement && document.activeElement.id), "play", "the focus is back on the button it came from");
  });
  test("selection handles by keyboard: arrows move a second, Page Up / Down ten, and screen readers get the new value", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openExport(page, "a120");
    await page.eval(() => document.querySelector("#exA").focus());
    await page.key("ArrowRight"); await page.key("ArrowRight");
    await page.eval(() => document.querySelector("#exB").focus());
    await page.key("PageDown");
    const s = await page.eval(() => ({ a: window.__player.exportPanel.a, b: window.__player.exportPanel.b, now: [document.querySelector("#exA").getAttribute("aria-valuenow"), document.querySelector("#exB").getAttribute("aria-valuenow")] }));
    near(s.a, 0.1, 1e-6, "in point 2 s into 20"); near(s.b, 0.5, 1e-6, "out point 10 s before the end");
    assert.deepEqual(s.now, ["10", "50"]);
    await page.key("End");
    near(await page.eval(() => window.__player.exportPanel.b), 1, 1e-9, "End: back to the end of the song");
  });
  test("a selection that would not fit in a WAV file (over 4 GB): refused with a note, nothing starts", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await openExport(page, "a120");
    const s = await page.eval(() => { const ex = window.__player.exportPanel, real = ex.length; window.__playerLastExport = null; ex.length = 9e8; document.querySelector("#exGo").click(); const r = { busy: ex.busy, note: document.querySelector("#exNote").textContent }; ex.length = real; return r; });
    assert.equal(s.busy, false); assert.match(s.note, /4 GB/);
    await sleep(300);
    assert.equal(await page.eval(() => window.__playerLastExport), null, "no file was written");
  });
};
