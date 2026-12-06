// codec-check.mjs — checks the JS codec (SpecCodec in player/stems/separate-core.js) against reference data made with PyTorch:
//   encoding against torch.stft, decoding (of the ONNX model's output) against the whole PyTorch model's result; prints errors (dB) and timings.
//   node tools/separate/codec-check.mjs <dir> [layout nfft hop chunk sources]      (left out = scnet 4096 1024 132300 4)
//   <dir> holds x.f32 (the two channels of audio), spec.f32 (the torch.stft result), out.f32 (the model's output), y.f32 (the whole PyTorch model's result)
//   and, for a model with a waveform branch, wave_out.f32. dump.py writes them for SCNet (layout scnet); export_spec.py with DUMP=<dir> writes them for
//   RoFormer (layout center) and HTDemucs (layout demucs), and the "catalog:" line it prints gives nfft, hop and chunk.
import { readFileSync, existsSync } from "node:fs";
import { SpecCodec } from "../../player/stems/separate-core.js";
const [d, layout = "scnet", nfft = 4096, hop = 1024, cs = 132300, sources = 4] = process.argv.slice(2).map((v, i) => (i < 2 ? v : +v));
if (!d) { console.error("usage: node tools/separate/codec-check.mjs <dir> [layout nfft hop chunk sources]"); process.exit(2); }
const f = (n) => { const b = readFileSync(`${d}/${n}.f32`); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
const x = f("x"), spec = f("spec"), out = f("out"), y = f("y"), wave = existsSync(`${d}/wave_out.f32`) ? f("wave_out") : null, c = new SpecCodec({ layout, nfft, hop, chunk: cs, sources });
const rel = (a, b) => { let e = 0, p = 0; for (let i = 0; i < b.length; i++) { e += (a[i] - b[i]) ** 2; p += b[i] ** 2; } return 10 * Math.log10(e / p); };
console.log(layout, "T", c.T, "F", c.F, "sizes", c.inSize === spec.length, c.outSize === out.length);
let t = performance.now(); const mine = c.encode(x.subarray(0, cs), x.subarray(cs)); const te = performance.now() - t;
console.log("  encode vs torch.stft:", rel(mine, spec).toFixed(1), "dB", te.toFixed(0), "ms");
t = performance.now(); const st = c.decode(out, wave); const td = performance.now() - t;
const flat = new Float32Array(y.length); st.forEach((p, s) => p.forEach((ch, k) => flat.set(ch, (s * 2 + k) * cs)));
console.log("  decode(onnx out) vs torch full model:", rel(flat, y).toFixed(1), "dB", td.toFixed(0), "ms");
