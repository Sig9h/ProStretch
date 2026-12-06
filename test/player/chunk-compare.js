// chunk-compare.js — is chunked decoding (player/audio/chunked.js + chunk-formats.js) right: real files compared sample by sample with "decoding the whole file with decodeAudioData".
// Must run in the browser (Node has no decodeAudioData): with the development server running, in the page's console
//   const { compare } = await import("/test/player/chunk-compare.js"); console.table(await compare(["/test/tmp-chunk/a16.wav", …]));
//   test/tmp-chunk/ is not in the repository: put your own files there (the names say the format: a16/a24/af32.wav = 16/24-bit/float WAV, a16.aiff,
//   enc16/enc44.flac = FLAC at 48/44.1 kHz, at/afc/at44/ff.m4a = AAC from different encoders, o.opus, v.ogg, real.* = any song in that format);
//   test/player/e2e/12-formats.spec.mjs shows how to make them from a synthetic WAV with ffmpeg.
// For each file it reports: format, how many samples the length is off, maximum and relative error (error energy / signal energy) at several positions, and the most likely offset when the error is large.
import { openChunked, PAGE } from "/player/audio/chunked.js";

async function whole(file, rate) {
  const Ctx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext, ctx = new Ctx(2, 1, rate);
  const buf = await ctx.decodeAudioData(await file.arrayBuffer());
  return [buf.getChannelData(0), buf.numberOfChannels > 1 ? buf.getChannelData(1) : buf.getChannelData(0)];
}
function diff(a, b, n) { let max = 0, err = 0, en = 0; for (let i = 0; i < n; i++) { const d = a[i] - b[i]; if (Math.abs(d) > max) max = Math.abs(d); err += d * d; en += b[i] * b[i]; } return { max, rel: en > 0 ? err / en : err }; }

export async function compare(urls, { windows = 7, span = 30000 } = {}) {
  const rows = [];
  for (const url of urls) {
    const row = { file: url.split("/").pop() };
    try {
      const blob = await (await fetch(url)).blob(), file = new File([blob], row.file);
      const t0 = performance.now();
      let src = await openChunked(file, 48000);
      if (!src) { row.kind = "(not chunked)"; rows.push(row); continue; }
      if (src.rate !== 48000) src = await openChunked(file, src.rate);
      row.kind = src.kind; row.rate = src.rate; row.openMs = Math.round(performance.now() - t0);
      const ref = await whole(file, src.rate);
      row.lenDiff = src.length - ref[0].length;
      const n = Math.min(src.length, ref[0].length);
      let worstMax = 0, worstRel = 0, where = 0, shift = "";
      // the start, the end, a few places in the middle, plus a page seam (the end of one page and the start of the next)
      const spots = [0, Math.max(0, n - span)];
      for (let k = 1; k <= windows; k++) spots.push(Math.floor((n - span) * (k / (windows + 1))));
      for (let pg = 1; pg * PAGE + span / 2 < n && pg <= 3; pg++) spots.push(pg * PAGE - span / 2);
      for (const at of spots) {
        const got = await src.readOut(at, span), m = Math.min(span, got[0].length, n - at);
        for (let c = 0; c < 2; c++) {
          const d = diff(got[c], ref[c].subarray(at, at + m), m);
          if (d.rel > worstRel) { worstRel = d.rel; where = at; }
          if (d.max > worstMax) worstMax = d.max;
        }
      }
      // also compare pages (getPage) with the matching positions of the whole song: page 1
      if (src.pages > 1) { const pg = await src.getPage(1), m = Math.min(pg[0].length, n - PAGE); const d = diff(pg[0], ref[0].subarray(PAGE, PAGE + m), m); if (d.rel > worstRel) { worstRel = d.rel; where = PAGE; } if (d.max > worstMax) worstMax = d.max; }
      if (worstRel > 1e-3) {                       // no match: check whether it is shifted by a few samples overall
        const got = await src.readOut(where, span); let best = 0, bestErr = Infinity;
        for (let s = -4096; s <= 4096; s++) { if (where + s < 0 || where + s + 8000 > n) continue; let e = 0; for (let i = 2000; i < 8000 && e < bestErr; i += 3) { const d = got[0][i] - ref[0][where + s + i]; e += d * d; } if (e < bestErr) { bestErr = e; best = s; } }
        shift = String(best);
      }
      row.maxErr = +worstMax.toExponential(2); row.relErr = +worstRel.toExponential(2); row.worstAt = where; row.shift = shift;
    } catch (err) { row.error = String((err && err.message) || err); }
    rows.push(row);
  }
  return rows;
}
