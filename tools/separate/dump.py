# dump.py <config.yaml> <ckpt> <song.wav> <model.onnx> <output-dir> — prepares SCNet reference data for codec-check.mjs and swift-check/main.swift:
#   cuts a chunk (132300 samples) from 10 s in, and saves the input x, the torch.stft result spec, the ONNX model's output out and the whole PyTorch model's result y (all .f32).
#   The MSST environment variable points to the Music-Source-Separation-Training source; run it in tools/separate/ (it needs stub/).
import sys, os
sys.path.insert(0, os.environ["MSST"]); sys.path.insert(0, "stub")
import torch, numpy as np, soundfile as sf
from utils.settings import get_model_from_config
model, cfg = get_model_from_config("scnet", sys.argv[1]); sd = torch.load(sys.argv[2], map_location="cpu", weights_only=True)
model.load_state_dict(sd.get("state", sd.get("state_dict", sd)) if isinstance(sd, dict) else sd); model.eval()
cs = 132300; mix, sr = sf.read(sys.argv[3], dtype="float32"); x = torch.from_numpy(mix.T[:, 441000:441000 + cs].copy())
with torch.no_grad(): y = model(x[None])[0]
hop = 1024; pad = hop - cs % hop
if (cs + pad) // hop % 2 == 0: pad += hop
xp = torch.nn.functional.pad(x, (0, pad)); sp = torch.view_as_real(torch.stft(xp, n_fft=4096, hop_length=1024, win_length=4096, center=True, normalized=True, return_complex=True))
sp = sp.permute(0, 3, 1, 2).reshape(1, 4, sp.shape[1], sp.shape[2])
import onnxruntime as ort
out = ort.InferenceSession(sys.argv[4], providers=["CPUExecutionProvider"]).run(None, {"spec": sp.numpy()})[0]
d = sys.argv[5]; x.numpy().tofile(d + "/x.f32"); sp.numpy().tofile(d + "/spec.f32"); out.tofile(d + "/out.f32"); y.numpy().tofile(d + "/y.f32"); print(sp.shape, out.shape, y.shape)
