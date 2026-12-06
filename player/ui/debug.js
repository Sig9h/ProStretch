// debug.js — debug info: a block of small text at the top of the screen (for when there are no developer tools to look at, as in the app).
//   How to turn it on: ?debug=1 in the page URL (it also shows the "Show Debug Info" row in settings, which turns it off and on again).
// Shows: whether it is in the app, audio engine state (sample rate, output latency), buffer and underruns, the song playing, playback position, library analysis progress, recent errors.
//
// For "an occasional click", look at line 3:
//   under  total time and count of silence padded because the playback thread could not get rendered sound; if it grows, the clicks are underruns (rendering cannot keep up, more likely at high sample rates);
//   buf    ms left in the buffer now and the lowest since opening (min near 0 means close to underrun);
//   late   the longest gap between two frames on the display side (main-thread stalls; they do not cause clicks directly, but the render thread is often busy at the same time).
//   stalls the last few UI stalls (two frames more than 120 ms apart): how long, and how many seconds after loading a song. For "the UI freezes when changing songs".
//   clicks without under growing: not underruns, most likely the sound card / system side (sample-rate conversion, another program grabbing the sound card).
//   (the few dozen ms of buffering right after loading / seeking do not count as underruns; min is only recorded once sound has started)
// For "distortion", look at line 4 (maxima over the last half second):
//   lim in   how many dB the limiter at the playback thread's output reduced (peaks rise after pitch shifts, compressor makeup gain; one or two dB is normal, a steady 4 dB or more sounds dull and flat);
//   out      how many dB the final limiter reduced, and the incoming peak in dBFS. It only works when "the EQ is boosted" or "a metronome click hits a loud drum";
//            without it these two cases would clip (distortion); ×N = how many times it has acted since the start.
// Tapping this text = reset "lowest so far" and the counts and start recording again.
import { isNative, platform } from "../platform/native.js";
import { Player } from "../audio/player.js";

/**
 * @param app  what it reads: { player, lib, current (the song playing), loadAt() (when the last song load started, performance.now() time), profile(log) (hand track-loader.js an array to record slow song-change steps into; null = stop) }
 */
export function startDebug(app, { glassRefracts }) {
  const errors = [];
  const note = (msg) => { errors.push(String(msg).slice(0, 160)); if (errors.length > 4) errors.shift(); };
  const onError = (e) => note(`${e.message} @${(e.filename || "").split("/").pop()}:${e.lineno}`);
  const onReject = (e) => note(`promise: ${e.reason && (e.reason.message || e.reason)}`);
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onReject);
  const box = document.createElement("pre");
  box.id = "appDebug";
  box.style.cssText = "position:fixed;left:6px;right:6px;top:calc(env(safe-area-inset-top,0px) + 4px);z-index:9999;margin:0;padding:6px 8px;border-radius:10px;" +
    "background:rgba(0,0,0,.78);color:#5f5;font:11px/1.35 ui-monospace,Menlo,monospace;white-space:pre-wrap;cursor:pointer";
  document.body.appendChild(box);
  const t0 = performance.now();
  // the longest gap between two main-thread frames
  let lastFrame = 0, late = 0, raf = 0, alive = true;
  // Stall records: one entry per gap of 120 ms or more between frames: how long, and how many seconds after "loading a song" (app.loadAt(), recorded by track-loader.js). The last 4 are kept
  let shownAt = 0;                      // the time of the last return to the foreground: frames stop while in the background, which does not count as a stall
  const onShown = () => { shownAt = performance.now(); };
  document.addEventListener("visibilitychange", onShown);
  const stalls = [];
  const slow = [];                      // steps of a song change that took 12 ms or more on the main thread (recorded by track-loader.js's prof)
  app.profile(slow);
  const frame = (ts) => {
    if (!alive) return;
    if (lastFrame && !document.hidden) {
      const gap = ts - lastFrame;
      late = Math.max(late, gap);
      if (gap > 120 && performance.now() - shownAt > 1500 && gap < 5000) { const loadAt = app.loadAt(), at = loadAt ? (lastFrame - loadAt) / 1000 : NaN; stalls.push(`${Math.round(gap)}ms${Number.isFinite(at) && at < 60 ? ` @load+${at.toFixed(1)}s` : ""}`); if (stalls.length > 4) stalls.shift(); }
    }
    lastFrame = ts; raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  box.onclick = () => { app.player.resetStats(); late = 0; stalls.length = 0; slow.length = 0; };
  const ms = (x) => (Number.isFinite(x) ? `${Math.round(x)}ms` : "-");
  const timer = setInterval(() => {
    const p = app.player, ctx = p.ctx, cur = app.current, tracks = app.lib.tracks || [], st = p.stats || {};
    const m = p.takeMeters ? p.takeMeters() : { limIn: 0, limOut: 0, peak: -Infinity, outHits: 0 };
    const analyzed = tracks.filter((t) => t.bpm || t.error).length;
    const since = st.lastUnderAt ? ` · last ${Math.round((performance.now() - st.lastUnderAt) / 1000)}s ago` : "";
    box.textContent = [
      `${isNative() ? "App " + platform() : "browser"} · secure ${window.isSecureContext} · up ${((performance.now() - t0) / 1000).toFixed(0)}s · muted ${!!Player.muted}`,
      `ctx ${ctx ? `${ctx.state} ${ctx.sampleRate}Hz t=${ctx.currentTime.toFixed(1)} · out ${ms((ctx.outputLatency || 0) * 1000)} base ${ms((ctx.baseLatency || 0) * 1000)}` : "-"} · worklet ${!!p.node} · wasm ${!!p.wasm}`,
      `under ${ms(st.underTotal)} x${st.underEvents || 0}${since} · buf ${ms(st.bufMs)} min ${ms(st.minBufMs)} · backlog ${st.backlog || 0} · late ${ms(late)}`,
      `lim in −${m.limIn.toFixed(1)}dB · out −${m.limOut.toFixed(1)}dB x${m.outHits} · peak ${Number.isFinite(m.peak) ? `${m.peak > 0 ? "+" : ""}${m.peak.toFixed(1)}dBFS` : "-"}`,
      `play ${!!p.playing} · pos ${(p.position || 0).toFixed(1)}/${(p.duration || 0).toFixed(1)}s · ${cur ? (cur.title || "").slice(0, 28) : "-"}`,
      `tracks ${tracks.length} · analyzed ${analyzed} · bpm ${cur && cur.bpm ? cur.bpm.toFixed(1) : "-"} · refracts ${glassRefracts()}`,
      `stalls ${stalls.length ? stalls.join(" · ") : "-"}`,
      `slow ${slow.length ? slow.join(" · ") : "-"}`,
      ...errors.map((e) => "! " + e),
    ].join("\n");
  }, 500);
  return { stop() { alive = false; app.profile(null); clearInterval(timer); cancelAnimationFrame(raf); document.removeEventListener("visibilitychange", onShown); window.removeEventListener("error", onError); window.removeEventListener("unhandledrejection", onReject); box.remove(); } };
}
