# tools/separate — benchmarking and exporting stem-separation models

Used to produce the numbers in `player/README.md` ("Stem separation") and the files in `models/`.

For the model the apps ship with, `models/get-model.sh` does the setup below and runs `pklscan.py`, `export_scnet.py` and `export_coreml.py` by itself (see [models/README.md](../../models/README.md)). The other scripts are for measuring a model and for checking the codecs against PyTorch.

## Setup

- A Python 3.11 virtual environment with `pip install -r requirements.txt`. The packages the scripts import are pinned to exact versions; what those packages pull in themselves is left to pip, and nothing is hash-checked. coremltools, for `export_coreml.py`, is installed on macOS only.
- A checkout of [ZFTurbo/Music-Source-Separation-Training](https://github.com/ZFTurbo/Music-Source-Separation-Training) (MIT), with the `MSST` environment variable pointing to it.
- Two stand-ins in `stub/` keep large dependencies out. `stub/librosa` replaces `librosa.filters.mel`; it is condensed from librosa's own code (ISC, notice in the file), so librosa and its dependency tree are not needed. `stub/openunmix` stands in for the Wiener filter that HTDemucs imports but the released models do not use.

## Credits

The scripts run the model code in Music-Source-Separation-Training by Roman Solovyev (ZFTurbo, MIT), which packages SCNet ([starrytong/SCNet](https://github.com/starrytong/SCNet), MIT), the BS-RoFormer and Mel-Band RoFormer implementation by Phil Wang ([lucidrains/BS-RoFormer](https://github.com/lucidrains/BS-RoFormer), MIT) and HTDemucs ([facebookresearch/demucs](https://github.com/facebookresearch/demucs), MIT). Small parts of that code are restated in the export scripts (`scnet_core.py`, `export_spec.py`), and `export_coreml.py` adapts one function from coremltools (BSD-3-Clause, Apple). Each file names what it took; the licence texts are in [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md).

## Scripts

- `pklscan.py <ckpt>…` — lists the imports loading a PyTorch checkpoint would make, without unpickling it, and exits with status 1 on anything unexpected or anything it cannot follow. It reads what `torch.load` would unpickle (every `.pkl` entry of a zip checkpoint, or the pickles at the head of a non-zip one) and follows the pickle's stack and memo, so names fetched back from the memo are seen as what they are. Run it before loading any downloaded checkpoint. It is an extra look; the protection itself is that everything here loads with `weights_only=True`.
- `bench.py <model_type> <config.yaml> <ckpt> <cpu|mps> <threads> [clip.wav out_dir]` — forward time for one chunk, memory, and optionally separates a clip (half-overlap). `CHUNK=<samples>` overrides the chunk length.
- `export_scnet.py <model_type> <config.yaml> <ckpt> <out.onnx>` — exports the network between STFT and iSTFT (the small rfft / irfft inside is replaced by matrix products), checks it against PyTorch and times ONNX Runtime. `CHUNK=<samples>` sets the chunk length (the config's `chunk_size` when left out; `models/` uses `CHUNK=132300`). `SCNET_MODULE=models.scnet.scnet_tran` exports SCNet-Tran.
- `export_coreml.py <model_type> <config.yaml> <ckpt> <out.mlpackage> [fp16|fp32]` — the same network as a Core ML package for the iOS app, with the same `CHUNK` and `SCNET_MODULE` (export both with the same values); `models/` uses fp32.
- `scnet_core.py` — what those two share: loading the checkpoint, the frame count for a chunk, the matrix rfft / irfft and the part of the network that is exported.
- `export_spec.py <htdemucs|bs_roformer|mel_band_roformer> <config.yaml> <ckpt> <out.onnx>` — spectrum-in / spectrum-out ONNX for the `center` and `demucs` layouts. `CHUNK=<samples>` sets the chunk length for the RoFormer models (132300 when left out), `CLIP=<song.wav>` runs its check on real audio instead of noise, and `DUMP=<dir>` also writes the reference data the two codec checks below read.
- `dump.py <config.yaml> <ckpt> <song.wav> <model.onnx> <dir>` — writes the same reference data for SCNet (the `scnet` layout) from a real clip.
- `codec-check.mjs <dir> [layout nfft hop chunk sources]` — checks the JS codec (`player/stems/separate-core.js`) against that reference data: encoding against `torch.stft`, decoding against the whole PyTorch model. Left out, the arguments are `scnet 4096 1024 132300 4`; for the other layouts take them from the `catalog:` line `export_spec.py` prints.
- `swift-check/main.swift` — the same check, with the same arguments, for the app's Swift codec (`app/ios/App/App/ProStretchStemsCore.swift`); the build command is at the top of the file.
- `mem.py <onnx>` — time and peak memory of one ONNX Runtime run, and its distance from the reference output `export_scnet.py` saved beside the model.
