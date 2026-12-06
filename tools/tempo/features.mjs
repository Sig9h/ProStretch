// features.mjs — extracts features for deciding "should the measured tempo be multiplied by 2" (the same code as detectBeatgrid), for learn_linear.py and learn_mlp.py
//   node tools/tempo/features.mjs <audio dir> <out.jsonl> <labels: a dir with one .bpm per song | the metadata file of the GiantSteps MTG dataset> [slice slices]
//   slice / slices: only every slices-th song, starting at number slice, to split the work over several processes (each writing its own out.jsonl)
//   The shipped models use the GiantSteps Tempo audio with annotations_v2/tempo (the v2 annotations by Schreiber & Müller, CC BY 4.0) as the labels dir.
// One song per line: { id, truth (annotated BPM), bpm (measured now), feat: [...] (see octaveFeatures in analysis/tempo-octave.js) }; needs ffmpeg
import { detectBeatgrid, onsetEnvelope } from "../../analysis/beat-detect.js";
import { octaveFeatures, octaveSpectral } from "../../analysis/tempo-octave.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
const [dir, out, labels, shard = "0", shards = "1"] = process.argv.slice(2), SR = 22050;
if (!labels) { console.error("usage: node tools/tempo/features.mjs <audio dir> <out.jsonl> <labels dir | metadata .txt> [slice slices]"); process.exit(2); }
const labelOf = new Map();
if (labels.endsWith(".txt")) for (const l of fs.readFileSync(labels, "utf8").trim().split("\n").slice(1)) { const c = l.split("\t"); labelOf.set(c[0], parseFloat(c[6])); }
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".mp3")).sort().filter((_, i) => i % +shards === +shard);
const fh = fs.openSync(out, "w");
for (const f of files) {
  const id = f.replace(".LOFI.mp3", "").replace(".mp3", "");
  let truth = NaN;
  if (labels.endsWith(".txt")) truth = labelOf.get(id);
  else { try { truth = parseFloat(fs.readFileSync(`${labels}/${f.replace(".mp3", "")}.bpm`, "utf8")); } catch { /* no annotation */ } }
  if (!(truth > 0)) continue;
  let buf; try { buf = execFileSync("ffmpeg", ["-v", "quiet", "-i", `${dir}/${f}`, "-ac", "1", "-ar", String(SR), "-f", "f32le", "-"], { maxBuffer: 1 << 30 }); } catch { continue; }
  const x = new Float32Array(buf.buffer, buf.byteOffset, buf.length >> 2);
  const env = onsetEnvelope([x], SR); if (!env) continue;
  const g = detectBeatgrid([x], SR, { envelope: env, octave: false }); if (!g) continue;
  fs.writeSync(fh, JSON.stringify({ id, truth, bpm: g.bpm, alt: g.alternative, conf: g.confidence, feat: Array.from(octaveFeatures(env, g.bpm, g.anchor, SR), (v) => Math.round(v * 1e4) / 1e4), spec: octaveSpectral(env).map((v) => Math.round(v * 1e4) / 1e4) }) + "\n");
}
