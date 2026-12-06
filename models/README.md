# The bundled separation model

`models.json` describes one stem-separation model, SCNet-Tran (FP32, 3-second chunks), in the model-source format the player reads; every field is described at the top of `player/stems/stems.js`.
The model itself comes from [ZFTurbo/Music-Source-Separation-Training](https://github.com/ZFTurbo/Music-Source-Separation-Training) by Roman Solovyev (MIT; described in R. Solovyev, I. Kiselev, A. Stempkovskiy and T. Gabruseva, "Music-Source-Separation-Training (MSST): A Unified Framework for Training and Evaluating Music Demixing Models", arXiv:2607.23395, 2026): the checkpoint named in the entry's `source` field, converted for ProStretch. SCNet-Tran is that project's variant of SCNet (W. Tong et al., "SCNet: Sparse Compression Network for Music Source Separation", ICASSP 2024; code at [starrytong/SCNet](https://github.com/starrytong/SCNet), MIT) with transformer layers in place of its LSTMs. It was trained on MUSDB18-HQ (Z. Rafii et al., 2019, [doi:10.5281/zenodo.3338373](https://doi.org/10.5281/zenodo.3338373)), which may be used for educational, non-commercial purposes only. The entry's `license` field is the code licence of the repository the checkpoint comes from.

The model files themselves (`scnet-tran.onnx` and the `scnet-tran.mlpackage/` folder) are not in this repository: they are large, and whether to redistribute them is your decision. With the files next to `models.json`, an app build (`app/scripts/build-web.mjs`) packs them, and the app installs the model at first start.

## Making the model files

Run the script from the repository root; it asks before it downloads anything:

```bash
sh models/get-model.sh
```

On Windows, run `models\get-model.bat`. It needs Node.js 22 or later, git, curl and Python 3.11, and 1 GB or more of disk in `models/.work/` (safe to delete afterwards). What it does:

1. Checks out the training code at a fixed commit and creates a Python environment with the pinned packages in [`tools/separate/requirements.txt`](../tools/separate/requirements.txt).
2. Downloads the checkpoint named in `source` and its config from that project's release, and checks their size and SHA-256.
3. Lists what the checkpoint would import, without unpickling it (`tools/separate/pklscan.py`), and stops on anything unexpected.
4. Exports `scnet-tran.onnx` with `tools/separate/export_scnet.py` (3-second chunks) and, on macOS, `scnet-tran.mlpackage` with `tools/separate/export_coreml.py` (FP32). Core ML conversion needs macOS, so on Windows and Linux only the `.onnx` is made.
5. Puts the files next to `models.json` and writes their `size` and `sha256` into it: the player checks both before it installs a model, and so does the app build. The export is reproducible: the `.onnx` and the Core ML weights come out byte for byte as listed in `models.json`; only two small Core ML description files differ from run to run.

`--no-coreml` skips the Core ML copy, `--out=<folder>` puts the files and an updated copy of `models.json` somewhere else, and `--yes` skips the question. To do the steps by hand, or to export another model, see [`tools/separate/README.md`](../tools/separate/README.md).

## Using them in ProStretch

- **In the apps**: nothing to do. `npm run ios` / `npm run android` in `app/` pack the model from this folder (see [app/README.md](../app/README.md)).
- **Import them**: Settings → Models → Import Models from Files…, and select `models.json` together with the `.onnx` file.
- **As a model source**: put the files in one folder on an https host that sends CORS headers (GitHub Pages, raw.githubusercontent.com and Hugging Face `resolve` URLs do; GitHub release asset downloads do not), then add the address of `models.json` under Settings → Models → Model Sources, or put it in `DEFAULT_SOURCES` in `player/stems/stems-ui.js`. Keep the folder structure.

The iOS app runs the Core ML copy listed under `coreml.files` when the model comes with the app or is installed from a model source; Import Models from Files… installs only the ONNX copy.
