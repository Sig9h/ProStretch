// separate.test.mjs — the runtime-independent parts of stem separation: spectral encoding / decoding, section overlap-add, model source format checks.
//   node test/player/separate.test.mjs
import { ScnetCodec, SpecCodec, frameLayout, separateSong, silenceGate, GATE_LO, GATE_HI } from "../../player/stems/separate-core.js";
import { parseCatalog } from "../../player/stems/stems.js";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { if (cond) pass++; else { fail++; console.log("FAIL", name, detail); } };
const snr = (a, b) => { let e = 0, p = 0; for (let i = 0; i < a.length; i++) { e += (a[i] - b[i]) ** 2; p += b[i] ** 2; } return 10 * Math.log10(p / Math.max(e, 1e-30)); };
const noise = (n, seed) => { const x = new Float32Array(n); let s = seed; for (let i = 0; i < n; i++) { s = (s * 1664525 + 1013904223) >>> 0; x[i] = (s / 2 ** 32 - 0.5) * 0.8; } return x; };

// frame count: a section's frame count must be even (the model does a real FFT along time); the same as the export script computes
for (const [chunk, T] of [[132300, 132], [242550, 238], [485100, 476]]) { const f = frameLayout(chunk, 1024); ok(`frames for ${chunk}`, f.frames === T && f.frames % 2 === 0, String(f.frames)); }

// encode then decode: using "the input spectrum" unchanged as every source's output must give back the original sound (two sources, two channels, no crosstalk)
{
  const chunk = 16384, c = new ScnetCodec({ nfft: 1024, hop: 256, chunk, sources: 2 }), l = noise(chunk, 1), r = noise(chunk, 2);
  const spec = c.encode(l, r), out = new Float32Array(c.outSize), plane = c.F * c.T;
  out.set(spec, 0);                                                                   // source 0 = unchanged
  out.set(spec.subarray(2 * plane), 4 * plane); out.set(spec.subarray(0, 2 * plane), 6 * plane);   // source 1 = left and right swapped
  const st = c.decode(out);
  ok("round trip", snr(st[0][0], l) > 100 && snr(st[0][1], r) > 100, `${snr(st[0][0], l).toFixed(0)} dB`);
  ok("source / channel layout", snr(st[1][0], r) > 100 && snr(st[1][1], l) > 100);
  ok("tensor sizes", c.inSize === 4 * 513 * c.T && c.outSize === 2 * c.inSize);
}

// whole song: model = "the first source gets everything, the second half"; every length (less than a section, exactly a few sections, a little more) must be pieced back to the exact sample
for (const n of [5000, 16384, 24576, 40000, 16384 * 3 + 7]) {
  const chunk = 16384, c = new ScnetCodec({ nfft: 1024, hop: 256, chunk, sources: 2 }), l = noise(n, 3), r = noise(n, 4), plane4 = 4 * c.F * c.T;
  const got = [[new Float32Array(n), new Float32Array(n)], [new Float32Array(n), new Float32Array(n)]];
  let covered = 0, calls = 0, reports = 0, lastProgress = [0, 0];
  const done = await separateSong({ left: l, right: r, codec: c,
    run: async (spec) => { const o = new Float32Array(c.outSize); o.set(spec, 0); for (let i = 0; i < plane4; i++) o[plane4 + i] = spec[i] * 0.5; return o; },
    onBlock: (start, count, stems) => { ok(`blocks in order (n=${n})`, start === covered); covered += count; calls++; stems.forEach((p, s) => p.forEach((ch, k) => got[s][k].set(ch, start))); },
    onProgress: (d, t) => { reports++; lastProgress = [d, t]; } });
  ok(`covers the whole song (n=${n})`, done === true && covered === n, String(covered));
  ok(`stitched back (n=${n})`, snr(got[0][0], l) > 80 && snr(got[0][1], r) > 80, `${snr(got[0][0], l).toFixed(0)} dB`);
  ok(`second source (n=${n})`, snr(got[1][0], l.map((v) => v * 0.5)) > 80);
  ok(`progress ends at done = total, one report per section (n=${n})`, reports === Math.ceil(n / (chunk / 2)) + 1 && lastProgress[0] === reports && lastProgress[1] === reports, `${reports} reports, last ${lastProgress}`);
}
// start of the song: the first section starts half a section before the song, so its first half-section also has two overlapping sections (model = errors at both ends of a section: the first half-section must not be worse than the middle)
{
  const c = new ScnetCodec({ nfft: 1024, hop: 256, chunk: 16384, sources: 1 }), n = 60000, l = noise(n, 11), r = noise(n, 12), got = new Float32Array(n);
  let runs = 0, blocks = 0, firstStart = -1;
  // a fake model: returns its input, but adds an error to the first 2000 samples of every section (added after decoding, hence the wrapped codec)
  const bad = Object.create(c); bad.decode = (o, w) => { const parts = c.decode(o, w); for (const pair of parts) for (const ch of pair) for (let i = 0; i < 2000; i++) ch[i] += 0.25; return parts; };
  await separateSong({ left: l, right: r, codec: bad, run: async (spec) => { runs++; return spec.slice(); }, onBlock: (st, count, stems) => { if (firstStart < 0) firstStart = st; blocks++; got.set(stems[0][0], st); } });
  let e0 = 0, e1 = 0; for (let i = 0; i < 2000; i++) { e0 += (got[i] - l[i]) ** 2; e1 += (got[16384 + i] - l[16384 + i]) ** 2; }
  ok("lead-in chunk is computed but not emitted", firstStart === 0 && runs === blocks + 1, `runs ${runs} blocks ${blocks}`);
  ok("song start is overlapped like the middle", e0 < e1 * 3 && e0 < 2000 * 0.25 * 0.25 * 0.05, `start ${e0.toFixed(3)} mid ${e1.toFixed(3)}`);
}
// silence gate: every stem zeroed where the original is silent, untouched where there is sound, a smooth transition in between
{
  const n = 20000, l = new Float32Array(n), r = new Float32Array(n), g = new Float32Array(n).fill(9);
  ok("gate: loud block untouched", silenceGate(noise(n, 3), noise(n, 4), n, g) === false && g[0] === 9);
  for (let i = 8000; i < n; i++) { l[i] = 0.3 * Math.sin(i * 0.05); r[i] = l[i]; }
  ok("gate: silent head detected", silenceGate(l, r, n, g) === true);
  let maxStep = 0; for (let i = 1; i < n; i++) maxStep = Math.max(maxStep, Math.abs(g[i] - g[i - 1]));
  ok("gate: 0 in silence, 1 from the onset on, smooth", g[0] === 0 && g[7000] === 0 && g[8000] === 1 && g[n - 1] === 1 && maxStep < 0.005, `g[7600] ${g[7600].toFixed(2)} step ${maxStep.toFixed(4)}`);
  const q = new Float32Array(n).fill((GATE_LO * GATE_HI) ** 0.5); silenceGate(q, q, n, g);
  ok("gate: halfway in dB between the two thresholds", Math.abs(g[5000] - 0.5) < 1e-3, String(g[5000]));
  // whole song: the model outputs noise on silence → what is delivered is 0
  const c = new ScnetCodec({ nfft: 1024, hop: 256, chunk: 16384, sources: 1 }), song = new Float32Array(50000); for (let i = 30000; i < 50000; i++) song[i] = 0.4 * Math.sin(i * 0.03);
  const noisy = Object.create(c); noisy.decode = (o, w) => { const parts = c.decode(o, w); for (const pair of parts) for (const ch of pair) for (let i = 0; i < ch.length; i++) ch[i] += 0.001 * Math.sin(i * 1.7); return parts; };
  const out = new Float32Array(50000);
  await separateSong({ left: song, right: song, codec: noisy, run: async (spec) => spec.slice(), onBlock: (st, count, stems) => out.set(stems[0][0], st) });
  let quiet = 0, loud = 0; for (let i = 0; i < 29000; i++) quiet = Math.max(quiet, Math.abs(out[i])); for (let i = 31000; i < 49000; i++) loud += (out[i] - song[i]) ** 2;
  ok("song: model noise over silence is removed, music is kept", quiet === 0 && Math.sqrt(loud / 18000) < 0.002, `quiet peak ${quiet} loud err ${Math.sqrt(loud / 18000).toFixed(4)}`);
}

// stopping
{
  const c = new ScnetCodec({ nfft: 1024, hop: 256, chunk: 16384, sources: 1 }); let k = 0;
  const done = await separateSong({ left: noise(60000, 5), right: noise(60000, 6), codec: c, run: async (spec) => { k++; return spec.slice(); }, onBlock: () => {}, shouldStop: () => k >= 2 });
  ok("stop", done === false && k === 2);
}

// the other two layouts (RoFormer's center, HTDemucs's demucs): frame / bin counts, encode then decode gives back the original sound
for (const [layout, nfft, hop, chunk, T, F] of [["center", 2048, 441, 132300, 301, 1025], ["demucs", 4096, 1024, 485100, 474, 2048], ["center", 1024, 256, 16384, 65, 513], ["demucs", 1024, 256, 16000, 63, 512]]) {
  const c = new SpecCodec({ layout, nfft, hop, chunk, sources: 1 });
  ok(`${layout} ${nfft}/${hop} shape`, c.T === T && c.F === F, `${c.T} x ${c.F}`);
  if (chunk > 20000) continue;
  // a mostly low-frequency signal (the demucs layout drops the highest bin, so white noise would not come back)
  const l = new Float32Array(chunk), r = new Float32Array(chunk); for (let i = 0; i < chunk; i++) { l[i] = Math.sin(i * 0.05) * 0.4 + Math.sin(i * 0.31) * 0.2; r[i] = Math.cos(i * 0.021) * 0.5; }
  const st = c.decode(c.encode(l, r).slice());
  // the demucs layout drops 2 frames at each end (those frames touch the very ends of a section), so only the middle is compared; the center layout should give back the whole section
  const cut = layout === "demucs" ? nfft : 0, mid = (x) => x.subarray(cut, chunk - cut);
  ok(`${layout} round trip`, snr(mid(st[0][0]), mid(l)) > 80 && snr(mid(st[0][1]), mid(r)) > 80, `${snr(mid(st[0][0]), mid(l)).toFixed(0)} dB`);
}
ok("center layout needs chunk to be a multiple of hop", (() => { try { new SpecCodec({ layout: "center", nfft: 2048, hop: 441, chunk: 132301, sources: 1 }); return false; } catch { return true; } })());
// waveform branch + residual stem: model = "the spectral path gets half, the waveform path the other half", together the original; residual = original − that = 0
{
  const chunk = 16384, n = 40000, c = new SpecCodec({ layout: "center", nfft: 1024, hop: 256, chunk, sources: 1 }), l = noise(n, 7), r = noise(n, 8);
  const got = [[new Float32Array(n), new Float32Array(n)], [new Float32Array(n), new Float32Array(n)]];
  let sawWave = true;
  await separateSong({ left: l, right: r, codec: c, needWave: true, residual: true,
    run: async (spec, wave) => { if (!wave || wave.length !== 2 * chunk) sawWave = false; return { out: spec.map((v) => v * 0.5), wave: wave.map((v) => v * 0.5) }; },
    onBlock: (start, count, stems) => stems.forEach((p, s) => p.forEach((ch, k) => got[s][k].set(ch, start))) });
  ok("wave branch gets the chunk", sawWave);
  ok("spec half + wave half = the song", snr(got[0][0], l) > 60 && snr(got[0][1], r) > 60, `${snr(got[0][0], l).toFixed(0)} dB`);
  let rest = 0; for (let i = 0; i < n; i++) rest = Math.max(rest, Math.abs(got[1][0][i]));
  ok("residual stem = mix − sources", rest < 1e-3, String(rest));
}

// model sources
{
  const good = { id: "scnet-tran", name: "SCNet-Tran", family: "scnet", stems: ["drums", "bass", "other", "vocals"], chunk: 132300, url: "m.onnx", size: 100, sha256: "A".repeat(64), license: "MIT", licenseUrl: "https://example.org/LICENSE" };
  const cat = parseCatalog(JSON.stringify({ format: "prostretch-models", version: 1, name: "t", models: [good,
    { ...good, id: "bad id" }, { ...good, id: "x1", family: "unknown" }, { ...good, id: "x2", url: "http://example.org/m.onnx" }, { ...good, id: "x3", url: "javascript:alert(1)" },
    { ...good, id: "x4", stems: [] }, { ...good, id: "x5", chunk: 10 }, { ...good, id: "x6", nfft: 3000 }, { ...good, id: "ok2", url: "https://cdn.example.org/a.onnx", licenseUrl: "javascript:1" }] }), "https://example.org/dir/models.json");
  ok("catalog keeps only valid entries", cat.models.length === 2 && cat.models[0].id === "scnet-tran" && cat.models[1].id === "ok2", cat.models.map((m) => m.id).join(","));
  ok("relative url, defaults", cat.models[0].url === "https://example.org/dir/m.onnx" && cat.models[0].sha256 === "a".repeat(64) && cat.models[0].nfft === 4096 && cat.models[0].sampleRate === 44100);
  ok("non-https license link dropped", cat.models[1].licenseUrl === "");
  let threw = false; try { parseCatalog("{\"format\":\"other\",\"models\":[]}", "https://example.org/"); } catch { threw = true; }
  ok("wrong format rejected", threw);
  ok("localhost allowed for development", parseCatalog({ format: "prostretch-models", models: [{ ...good, url: "http://localhost:8125/m.onnx" }] }, "https://example.org/").models.length === 1);
  const small = parseCatalog({ format: "prostretch-models", models: [{ ...good, id: "no-hop", nfft: 512, hop: undefined }, { ...good, id: "with-hop", nfft: 512, hop: 128 }] }, "https://example.org/").models;
  ok("a small transform without a hop of its own (the default hop would be larger than it): dropped; with one: kept", small.length === 1 && small[0].id === "with-hop" && small[0].hop === 128, small.map((m) => m.id).join());
  const spec = parseCatalog({ format: "prostretch-models", models: [
    { ...good, id: "ht", family: "spec", layout: "demucs", wave: true, chunk: 485100 }, { ...good, id: "kim", family: "spec", layout: "center", nfft: 2048, hop: 441, chunk: 132300, stems: ["vocals"], residual: "instrumental" },
    { ...good, id: "bad1", family: "spec" }, { ...good, id: "bad2", family: "spec", layout: "center", nfft: 2048, hop: 441, chunk: 132301 }, { ...good, id: "bad3", family: "spec", layout: "weird" }] }, "https://example.org/").models;
  ok("spec family entries", spec.length === 2 && spec[0].layout === "demucs" && spec[0].wave === true && spec[1].residual === "instrumental" && spec[1].wave === false, JSON.stringify(spec.map((m) => [m.id, m.layout])));
  ok("scnet family = scnet layout", cat.models[0].layout === "scnet" && cat.models[0].residual === "");
}

console.log(fail ? `\n${fail} failed, ${pass} passed` : `all passed  (${pass} passed, 0 failed)`);
process.exit(fail ? 1 : 0);
