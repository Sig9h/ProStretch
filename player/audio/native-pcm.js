// native-pcm.js — section-by-section decoding with the system decoder inside the app (iOS: ProStretchPcmSource in app/ios/…/ProStretchFolderPlugin.swift; Android: app/android/…/ProStretchPcm.java).
//
// Why: the web page's decodeAudioData can only decode whole songs. A 7½-minute song decodes to 170 MB, and packed to 16 bits for the playback thread it is still 86 MB;
// during a song change the decoder's own overhead comes on top (measured above 500 MB), which is how iPhone's system kills the web process.
// The system decoder can start at any sample and decode as much as needed: memory holds only a few pages around the playhead (a page is about 11 s, 4 MB), whatever the song's length;
// a song change need not wait for the whole song to decode, playback starts as soon as the first page is decoded (a dozen or so ms). MP3, AAC / m4a, FLAC, ALAC and WAV all work.
// Resampling for a different sample rate is done on the native side too (the same windowed sinc as chunked.js: paged and whole-song results are identical, with no seams between pages).
//
// Same interface as chunked.js's ChunkedSource (PagedSource in paged-source.js), so the player (player.loadPaged) and the playback thread need not know which one it is.
// Decoded samples are read here as binary by URL (not base64 over the JS bridge): on iOS a temp file written natively, on Android decoded on the fly when the WebView reads the URL.
import { callNative, platform } from "../platform/native.js";
import { PagedSource, LOSSLESS_NAME, LONG_LOSSY, LONG_LOSSLESS } from "./paged-source.js";

const cap = typeof globalThis !== "undefined" ? globalThis.Capacitor : undefined;
const off = typeof location !== "undefined" && /[?&]pcm=0/.test(location.search);       // for tests: ?pcm=0 in the URL turns it off (for comparison)
const force = typeof location !== "undefined" && /[?&]pcm=1/.test(location.search);     // for tests: use it on Android whatever the length
// On Android only very long files use it: the Android WebView's own decoder is fast at whole songs (a 6-minute MP3 in 1.5 s on the emulator, over ten times faster than the system decoder),
// so for normal-length songs whole-song decoding starts sooner and measures BPM faster; but an hour-long mix decodes to 1.4 GB, more than a phone can hold, and only those are decoded in sections.
// lossy (MP3 / AAC / OGG…) from 24 MB (about 10 minutes at 320 kbps), lossless (FLAC / WAV / AIFF) from 120 MB (about 11 minutes)
const isLong = (file) => !!file && file.size > (LOSSLESS_NAME.test(file.name || "") ? LONG_LOSSLESS : LONG_LOSSY);
const KEEP = 2;                                       // pages kept on the main thread (re-decoding a page takes only a dozen or so ms, no need to keep more)
const READ_PIECE = 1 << 21;                           // frames per request in read() (16 MB of samples)

/** whether this file can use native section decoding. any = use it whatever the length (the export panel: start-up time does not matter, only that the whole song stays out of memory) */
export const canNativePcm = (file, any = false) => !off && !!file && typeof file.uri === "string" && !!cap && typeof cap.convertFileSrc === "function"
  && (platform() === "ios" || (platform() === "android" && (force || any || isLong(file))));

/** A paged source using the system decoder in the app (interface: see paged-source.js). Open with openNativePcm */
export class NativePcmSource extends PagedSource {
  constructor(file, outRate, pageSize, info) {
    super({ kind: "native", length: info.length, sampleRate: outRate, rate: info.fileRate || outRate, pageSize });
    this.native = true;                                 // the first page decodes in a dozen or so ms (playback can wait for it, see playPaged in track-loader.js)
    this._file = file; this._info = info; this._closed = false;
  }
  async _reopen() { this._info = await callNative("ProStretchFolder", "pcmOpen", { url: this._file.uri, rate: this.sampleRate }); }
  /** the native side keeps only a few songs open at a time and this one was pushed out (several others were opened while it played): reopen and try again.
   *  It says so either in the call's answer (CLOSED) or, when the page's data is fetched after that, with HTTP 410 */
  async _retry(once) {
    try { return await once(); }
    catch (err) {
      if (this._closed || !/CLOSED|HTTP 410/.test(String((err && (err.code || err.message)) || err))) throw err;
      await this._reopen();
      return once();
    }
  }
  /** read a section → [L, R] (two Float32Arrays, two views of the same memory). native = at the file's own sample rate; background = queued behind playback */
  _fetch(from, count, native, background = false) {
    return this._retry(async () => {
      const r = await callNative("ProStretchFolder", "pcmRead", { id: this._info.id, from, count, native, background });
      const res = await fetch(/^https?:/.test(r.url) ? r.url : cap.convertFileSrc(r.url));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = await res.arrayBuffer(), n = Math.min(r.frames, Math.floor(buf.byteLength / 8));
      return [new Float32Array(buf, 0, n), new Float32Array(buf, n * 4, n)];
    });
  }
  getPage(i) { const size = this.pageSize; return this._cachedPage(i, () => this._fetch(i * size, Math.min(size, this.length - i * size), false), KEEP); }
  /** audio [fromSec, toSec) at the file's own sample rate (for BPM measurement and waveforms).
   *  Asked for in pieces: the native side holds a request's samples until the page has read them, and refuses one that would take too much of its memory */
  async read(fromSec, toSec) {
    const a = Math.max(0, Math.round(fromSec * this.rate)), b = Math.max(a + 1, Math.round(toSec * this.rate)), n = b - a;
    if (n <= READ_PIECE) return { channels: await this._fetch(a, n, true), sampleRate: this.rate };
    const mem = new Float32Array(n * 2), l = mem.subarray(0, n), r = mem.subarray(n);
    let got = 0;
    for (; got < n;) {
      const [pl, pr] = await this._fetch(a + got, Math.min(READ_PIECE, n - got), true);
      if (!pl.length) break;                            // the file ended before its stated length
      l.set(pl.subarray(0, n - got), got); r.set(pr.subarray(0, n - got), got); got += Math.min(pl.length, n - got);
    }
    return { channels: got === n ? [l, r] : [l.subarray(0, got), r.subarray(0, got)], sampleRate: this.rate };
  }
  /** count samples from sample from at the sample rate requested on open (not cached; used when reading the whole song section by section for BPM, queued behind playback on the native side) */
  readOut(from, count) { return this._fetch(Math.max(0, from), Math.max(1, Math.min(count, this.length - from)), false, true); }
  /** progress-bar waveform: the whole song split into bins bins, the loudness (RMS) of each of bins [from, from + count). Computed natively, only these numbers come back */
  async peaks(bins, from, count) {
    const r = await this._retry(() => callNative("ProStretchFolder", "pcmPeaks", { id: this._info.id, bins, from, count }));
    return (r && r.rms) || [];
  }
  /** no longer needed: close the file on the native side */
  close() { if (this._closed) return; this._closed = true; this._dropPages(); callNative("ProStretchFolder", "pcmClose", { id: this._info.id }).catch(() => {}); }
}
/** Open a file for native section decoding. outRate = sound-card sample rate, size = samples per page. Returns null if it cannot be opened (the system cannot decode this file) */
export async function openNativePcm(file, outRate, size) {
  let info;
  try { info = await callNative("ProStretchFolder", "pcmOpen", { url: file.uri, rate: outRate }); }
  catch { return null; }
  return info && info.length > 0 ? new NativePcmSource(file, outRate, size, info) : null;
}
