// features-gtzan.mjs — "should it be doubled" features for GTZAN (ten genres, 30 s per song), for learn_mlp.py
//   node tools/tempo/features-gtzan.mjs <genres dir (with .wav in blues/ classical/ …)> <tempo annotation dir (gtzan_<genre>_<number>.bpm)> <out.jsonl> [slice slices]
//   audio: GTZAN genres.tar.gz (the marsyas/gtzan mirror on Hugging Face); annotations: tempo/ in github.com/TempoBeatDownbeat/gtzan_tempo_beat
//   (identical to gtzan/annotations/tempo in github.com/superbock/ISMIR2019: Böck, Davies & Knees, ISMIR 2019, after Marchand & Peeters, DAFx 2015). Needs ffmpeg
import { detectBeatgrid, onsetEnvelope } from "../../analysis/beat-detect.js";
import { octaveFeatures, octaveSpectral } from "../../analysis/tempo-octave.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs"; import path from "node:path";
const [root, ann, out, shard = "0", shards = "1"] = process.argv.slice(2), SR = 22050;
if (!out) { console.error("usage: node tools/tempo/features-gtzan.mjs <genres dir> <tempo annotation dir> <out.jsonl> [slice slices]"); process.exit(2); }
const files = [];
for (const g of fs.readdirSync(root)) { const d = path.join(root, g); if (fs.statSync(d).isDirectory()) for (const f of fs.readdirSync(d)) if (f.endsWith(".wav")) files.push([g, path.join(d, f), f]); }
files.sort((a, b) => a[2].localeCompare(b[2]));
const fh = fs.openSync(out, "w"), r4 = (v) => Math.round(v * 1e4) / 1e4;
for (const [genre, p, f] of files.filter((_, i) => i % +shards === +shard)) {
  const lab = path.join(ann, `gtzan_${genre}_${f.split(".")[1]}.bpm`);
  if (!fs.existsSync(lab)) continue;
  let buf; try { buf = execFileSync("ffmpeg", ["-v", "quiet", "-i", p, "-ac", "1", "-ar", String(SR), "-f", "f32le", "-"], { maxBuffer: 1 << 30 }); } catch { continue; }
  const x = new Float32Array(buf.buffer, buf.byteOffset, buf.length >> 2), env = onsetEnvelope([x], SR); if (!env) continue;
  const g = detectBeatgrid([x], SR, { envelope: env, octave: false }); if (!g) continue;
  fs.writeSync(fh, JSON.stringify({ id: `${genre}.${f.split(".")[1]}`, genre, truth: parseFloat(fs.readFileSync(lab, "utf8")), bpm: g.bpm,
    feat: Array.from(octaveFeatures(env, g.bpm, g.anchor, SR), r4), spec: octaveSpectral(env).map(r4) }) + "\n");
}
