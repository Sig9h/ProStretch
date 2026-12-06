// the paged decoding path (never decoding the whole song into memory): the browser always uses it for AIFF, so a synthetic AIFF tests playback, seeking and export
import { assert, boot, until, near, state, speed } from "./util.mjs";

/** load an AIFF with the same content in place of the synthetic WAV (16-bit, big-endian) */
async function loadAiff(page, { sec = 30, name = "paged.aiff" } = {}) {
  await page.eval(async (sec, name) => {
    const w = new DataView(T.wav({ sec, bpm: 120 })), rate = w.getUint32(24, true), n = w.getUint32(40, true) / 4;
    const buf = new ArrayBuffer(54 + n * 4), v = new DataView(buf), str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
    str(0, "FORM"); v.setUint32(4, 46 + n * 4); str(8, "AIFF"); str(12, "COMM"); v.setUint32(16, 18); v.setUint16(20, 2); v.setUint32(22, n); v.setUint16(26, 16);
    v.setUint16(28, 16383 + 15); v.setUint32(30, (rate << 16) >>> 0); v.setUint32(34, 0);      // sample rate: an 80-bit extended-precision float (44100 < 65536: the mantissa goes in the top 16 bits)
    str(38, "SSND"); v.setUint32(42, 8 + n * 4); v.setUint32(46, 0); v.setUint32(50, 0);
    for (let i = 0; i < n * 2; i++) v.setInt16(54 + i * 2, w.getInt16(44 + i * 2, true));
    await window.__player.loadFiles([new File([buf], name, { type: "audio/aiff", lastModified: 1700000000000 })]);
    await T.until(() => window.__player.lib.tracks.length === 1, 8000, "list loaded");
  }, sec, name);
}

export default (test) => {
  test("paged playback: it plays, the length is right, original tempo", async (ctx) => {
    const { page, open } = ctx;
    await open();
    await loadAiff(page);
    await page.click("#list .track");
    await until(page, () => window.__player.player.playing && window.__player.player.position > 0.2, "playing", 15000);
    const s = await page.eval(() => ({ paged: !!window.__player.player.paged, kind: window.__player.player.paged && window.__player.player.paged.source.kind, dur: window.__player.player.duration }));
    assert.equal(s.paged, true, "took the paged path"); assert.equal(s.kind, "aiff"); near(s.dur, 30, 0.05, "length");
    near(await speed(page, 1200), 1, 0.1, "original tempo");
  });
  test("paged playback: seeking to a later page plays on; ends by itself at the end", async (ctx) => {
    const { page, open, sleep } = ctx;
    await open();
    await loadAiff(page);
    await page.eval(() => window.__player.setMode("order"));
    await page.click("#list .track");
    await until(page, () => window.__player.player.playing && window.__player.player.position > 0.2, "playing", 15000);
    await page.eval(() => window.__player.loop.seekTo(25));
    await sleep(600);
    const s = await state(page);
    assert.ok(s.pos > 25 && s.pos < 27, `jumped onto the third page (now ${s.pos.toFixed(2)} s)`); assert.equal(s.playing, true);
    await until(page, () => !window.__player.current && !window.__player.player.playing, "stopped at the end", 12000);
  });
  test("paged playback, slowed and pitched down: still ends by itself", async (ctx) => {
    const { page, open } = ctx;
    await open();
    await loadAiff(page);
    await page.eval(() => window.__player.setMode("order"));
    await page.click("#list .track");
    await until(page, () => window.__player.player.playing && window.__player.player.position > 0.2, "playing", 15000);
    await page.eval(() => { window.__player.player.setParams({ tempo: 0.8, pitchSemitones: -3.5 }); window.__player.loop.seekTo(26); });
    await until(page, () => !window.__player.current && !window.__player.player.playing, "stopped at the end", 15000);
  });
  test("paged playback: a last page that cannot be decoded plays as silence, and the song still ends", async (ctx) => {
    const { page, open } = ctx;
    await open();
    await loadAiff(page);
    await page.eval(() => window.__player.setMode("order"));
    await page.click("#list .track");
    await until(page, () => window.__player.player.playing && window.__player.player.position > 0.2, "playing", 15000);
    await page.eval(() => {
      const src = window.__player.player.paged.source, get = src.getPage.bind(src), last = src.pages - 1;
      src.getPage = (i) => (i === last ? Promise.reject(new Error("end of file")) : get(i));
      window.__player.loop.seekTo(20);
    });
    await until(page, () => !window.__player.current && !window.__player.player.playing, "stopped at the end", 25000);
  });
  test("paged songs: the waveform progress bar is drawn while reading, complete at the end", async (ctx) => {
    const { page, open } = ctx;
    await open();
    await loadAiff(page);
    await page.click("#list .track");
    await until(page, () => { const t = window.__player.lib.tracks[0]; return t.peaks && t.peaks.length > 0 && t.detail && t.detail.length > 0; }, "waveform computed", 20000);
    assert.ok(await page.eval(() => Math.max(...window.__player.lib.tracks[0].peaks) > 0.5), "the waveform is not empty");
  });
  test("paged songs: the export panel does not decode the whole song, and the export length is right", async (ctx) => {
    const { page, open } = ctx;
    await open();
    await loadAiff(page, { sec: 12 });
    await page.eval(() => window.__player.openExport(window.__player.lib.tracks[0]));
    await until(page, () => window.__player.exportPanel.ready && !document.querySelector("#exGo").disabled, "export panel ready", 15000);
    assert.equal(await page.eval(() => window.__player.exportPanel.src.kind), "aiff", "uses the paged source");
    await page.click("#exGo");
    await until(page, () => !!window.__playerLastExport && !window.__player.exportPanel.busy, "export finished", 60000);
    const f = await page.eval(() => T.wavInfo(window.__playerLastExport.blob));
    near(f.frames / f.rate, 12, 0.02, "length");
  });
};
