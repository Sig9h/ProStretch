// playback-chain.test.mjs — the playback chain (worklet-chain.mjs) at the edges of a song: its last samples, the memory it hands back, and what a seek keeps.
//   · the end of a song: a burst in the last 200 samples comes out at tempo 1, 2 and 4 and an octave down, the song ends when it should,
//     and its natural end is no underrun (no silence counted, no "starved" sent to the render thread);
//   · memory: the processor hands sample data back with {type:"free"} when a paged song replaces a whole one, when a page falls far behind the playhead,
//     when a page of an earlier song arrives late, and on unload;
//   · after an underrun the render thread buffers more for 6 s; a seek or a song change inside those 6 s does not end that.
// uses the wasm implementation by default; node <this file> js switches to the JS implementation
import { SR, WASM, msgs, connect, makePair, toWorker, advanceClock } from "./worklet-chain.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${name}${detail ? "  " + detail : ""}`);
  cond ? pass++ : fail++;
};
/** a pair of ports that also records what the processor sends the render thread */
function spiedPair() {
  const pair = makePair(), sent = [], post = pair[0].postMessage;
  pair[0].postMessage = (m) => { sent.push(m); post(m); };
  return { pair, sent };
}
const lastUnder = () => msgs.filter((m) => m.type === "progress").map((m) => m.under || 0).pop() || 0;

console.log(`===== the end of a song (${WASM ? "wasm" : "js"}) =====`);
for (const [tempo, pitch] of [[1, 0], [2, 0], [4, 0], [1, -12], [2, -12]]) {
  // 2 s of silence with a noise burst in the last 200 samples: whatever comes out is the burst.
  // How much of a 200-sample burst the engine lets through depends on the tempo, so the measure is the same burst with a second of silence after it
  const n = SR * 2, x = new Float32Array(n);
  let seed = 7;
  for (let i = n - 200; i < n; i++) { seed = (seed * 1664525 + 1013904223) >>> 0; x[i] = seed / 4294967296 - 0.5; }
  const play = (src) => {
    const { pair, sent } = spiedPair();
    const proc = connect({ channels: 2, tempo, pitchSemitones: pitch, formantSt: 0 }, { channels: [src, Float32Array.from(src)] }, pair);
    proc._onMsg({ type: "play" });
    const outL = new Float32Array(128), outR = new Float32Array(128);
    let total = 0, energy = 0, ended = false, finite = true;
    for (let q = 0; q < 6000 && !ended; q++) {
      outL.fill(0); outR.fill(0);
      proc.process([], [[outL, outR]]);
      for (let i = 0; i < 128; i++) { energy += outL[i] * outL[i]; if (!Number.isFinite(outL[i])) finite = false; }
      total += 128;
      ended = msgs.some((m) => m.type === "ended");
    }
    return { energy, ended, finite, seconds: total / SR, under: lastUnder(), starved: sent.filter((m) => m.type === "starved").length };
  };
  const longer = new Float32Array(n + SR); longer.set(x);
  const inside = play(longer), atEnd = play(x), share = atEnd.energy / inside.energy, song = n / SR / tempo;
  ok(`tempo ${tempo} pitch ${pitch}: the last 200 samples come out`, atEnd.finite && inside.energy > 0 && share >= 0.95, `${(share * 100).toFixed(1)}% of what the same burst gives inside a song (at least 95%)`);
  ok(`tempo ${tempo} pitch ${pitch}: ends after the song, within half a second`, atEnd.ended && atEnd.seconds >= song - 0.01 && atEnd.seconds <= song + 0.5, `ended after ${atEnd.seconds.toFixed(3)} s, the song lasts ${song.toFixed(3)} s`);
  ok(`tempo ${tempo} pitch ${pitch}: the natural end is not an underrun`, atEnd.under === 0 && atEnd.starved === 0, `under ${atEnd.under} ms, "starved" sent ${atEnd.starved} times`);
}

console.log("===== memory handed back =====");
{
  const frees = () => msgs.filter((m) => m.type === "free").flatMap((m) => m.buffers);
  const tone = (n, f = 330) => { const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = 0.3 * Math.sin((2 * Math.PI * f * i) / SR); return x; };
  const SIZE = 1 << 16, n = SIZE * 12, whole = [tone(SR), tone(SR, 440)];
  const proc = connect({ channels: 2, tempo: 4, pitchSemitones: 0, formantSt: 0 }, { channels: whole });
  ok("nothing is handed back while the song is loaded", frees().length === 0);

  // a paged song replaces the whole one
  proc._onMsg({ type: "loadPaged", length: n, size: SIZE, gen: 1, nch: 2 });
  const afterLoad = frees();
  ok("loadPaged hands back the whole song that was loaded", afterLoad.length === 2 && afterLoad.includes(whole[0].buffer) && afterLoad.includes(whole[1].buffer), `${afterLoad.length} buffers`);

  // play the paged song through: pages are served as asked, and the ones far behind the playhead come back
  const served = new Map();
  let seen = 0;
  const serve = () => {
    for (; seen < msgs.length; seen++) if (msgs[seen].type === "needPage" && msgs[seen].gen === 1 && !served.has(msgs[seen].i)) {
      const page = [tone(SIZE), tone(SIZE, 440)];
      served.set(msgs[seen].i, page);
      proc._onMsg({ type: "page", i: msgs[seen].i, gen: 1, channels: page });
    }
  };
  serve();
  proc._onMsg({ type: "play" });
  const outL = new Float32Array(128), outR = new Float32Array(128);
  let most = 0, ended = false;
  for (let q = 0; q < 4000 && !ended; q++) {
    proc.process([], [[outL, outR]]); serve();
    most = Math.max(most, proc.paged.pages.size);
    ended = msgs.some((m) => m.type === "ended");
  }
  const back = new Set(frees());
  const early = [...served.entries()].filter(([i]) => i <= 8), returned = early.filter(([, page]) => back.has(page[0].buffer) && back.has(page[1].buffer)).length;
  ok("the paged song plays to its end", ended && served.size === 12, `${served.size} of 12 pages asked for`);
  ok("pages far behind the playhead are handed back", returned === early.length, `${returned} of the first ${early.length} pages returned`);
  ok("only the pages near the playhead are kept", most <= 6, `at most ${most} pages held at once`);

  // a page of an earlier song arrives late
  const stale = [tone(SIZE), tone(SIZE)], before = frees().length;
  proc._onMsg({ type: "page", i: 3, gen: 0, channels: stale });
  const afterStale = frees();
  ok("a page of an earlier song is handed straight back", afterStale.length === before + 2 && afterStale.includes(stale[0].buffer) && !proc.paged.pages.has(3));

  // a new paged song, then unload: the pages still held come back each time
  const held = [...proc.paged.pages.values()];
  proc._onMsg({ type: "loadPaged", length: n, size: SIZE, gen: 2, nch: 2 });
  const afterSecond = new Set(frees());
  ok("loadPaged hands back the pages of the song before", held.length > 0 && held.every((page) => afterSecond.has(page[0].buffer) && afterSecond.has(page[1].buffer)), `${held.length} pages were held`);
  const fresh = [tone(SIZE), tone(SIZE)];
  proc._onMsg({ type: "page", i: 0, gen: 2, channels: fresh });
  proc._onMsg({ type: "unload" });
  ok("unload hands back the pages held", frees().includes(fresh[0].buffer) && frees().includes(fresh[1].buffer) && proc.src === null);
  const again = [tone(SR), tone(SR)], another = [tone(SR), tone(SR)];
  proc._onMsg({ type: "load", channels: again });
  proc._onMsg({ type: "load", channels: another });
  ok("load hands back the whole song before it", frees().includes(again[0].buffer) && !frees().includes(another[0].buffer));
}

console.log("===== the render thread after an underrun =====");
{
  // the render thread alone, with this test in the processor's place: it sends input and never says anything was played,
  // so the render thread sends until the water level is reached and what it has sent by then is the level
  const start = () => {
    const [mine, theirs] = makePair();
    let posted = 0, round = 0;                // posted = what the render thread has sent in its current round (it counts from zero after a reset)
    mine.onmessage = (e) => { if (e.data.type !== "out") return; if (e.data.gen !== round) { round = e.data.gen; posted = 0; } posted = Math.max(posted, e.data.posted); };
    toWorker({ type: "init", wasm: WASM, port: theirs, sampleRate: SR, channels: 2, tempo: 1, pitchSemitones: 0 });
    const fill = () => { for (let k = 0; k < 40; k++) mine.postMessage({ type: "in", chunks: [new Float32Array(4096), new Float32Array(4096)] }); return posted; };
    return { port: mine, fill };
  };
  const seconds = (samples) => `${(samples / SR).toFixed(3)} s`;
  advanceClock(60000);
  const steadyLevel = start().fill();
  ok("steady: about 0.18 s is sent ahead", steadyLevel > 0.18 * SR && steadyLevel <= 0.18 * SR + 512, seconds(steadyLevel));

  advanceClock(60000);
  const chain = start();
  chain.port.postMessage({ type: "starved" });
  const starvedLevel = chain.fill();
  ok("after an underrun: about 0.35 s is sent ahead", starvedLevel > 0.35 * SR && starvedLevel <= 0.35 * SR + 512, seconds(starvedLevel));
  // a seek (the processor's "reset") two seconds later: counting starts again, and the level is still the higher one
  advanceClock(2000);
  chain.port.postMessage({ type: "reset", gen: 1 });
  const afterSeek = chain.fill();
  ok("a seek inside the 6 s keeps the higher level", afterSeek > 0.35 * SR && afterSeek <= 0.35 * SR + 512, seconds(afterSeek));
  // 6 s after the underrun the level is the steady one again
  advanceClock(4100);
  chain.port.postMessage({ type: "reset", gen: 2 });
  const later = chain.fill();
  ok("6 s after the underrun the level is the steady one", later > 0.18 * SR && later <= 0.18 * SR + 512, seconds(later));
}

console.log(`\n${fail === 0 ? "all passed" : fail + " failed"}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
