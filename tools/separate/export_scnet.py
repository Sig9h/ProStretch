# export_scnet.py <model_type> <config> <ckpt> <out.onnx> — exports the "middle part of the network" of SCNet to ONNX: STFT / iSTFT stay outside, and the rfft / irfft inside are replaced with matrix multiplications
#   (that part is in scnet_core.py, shared with export_coreml.py; the MSST, SCNET_MODULE and CHUNK environment variables are described there).
#   Also writes <out.onnx>.in.npy and <out.onnx>.out.npy, the input and reference output that mem.py reads.
import sys, os, time, json
import scnet_core
import torch, numpy as np
mt, cfgp, ckpt, out = sys.argv[1:5]
model, cfg, sep = scnet_core.load(mt, cfgp, ckpt)
cs, pad, T = scnet_core.frames(model, cfg)
core = scnet_core.Core(model)
x = scnet_core.example(model, T)
with torch.no_grad():
    ref = core(x)                                                    # with the model's own rfft / irfft
    sep.FeatureConversion.forward = scnet_core.matrix_fft(T)
    new = core(x)
    print(json.dumps(dict(T=T, pad=pad, matmul_vs_fft_maxdiff=float((ref - new).abs().max()), ref_max=float(ref.abs().max()))))
    t = time.time()
    torch.onnx.export(core, (x,), out, input_names=["spec"], output_names=["out"], opset_version=17, dynamo=False)
    print("exported in", round(time.time() - t, 1), "s", round(os.path.getsize(out) / 1e6, 1), "MB")
import onnx, onnxruntime as ort
from collections import Counter
g = onnx.load(out); print("ops:", dict(Counter(nd.op_type for nd in g.graph.node).most_common()))
for th in (1, 4):
    so = ort.SessionOptions(); so.intra_op_num_threads = th
    s = ort.InferenceSession(out, so, providers=["CPUExecutionProvider"])
    y = s.run(None, {"spec": x.numpy()})[0]; ts = []
    for _ in range(2): t = time.time(); s.run(None, {"spec": x.numpy()}); ts.append(time.time() - t)
    print(json.dumps(dict(ort_cpu_threads=th, fwd_s=round(min(ts), 3), xrt=round(cs / 44100 / min(ts), 2), maxdiff_vs_torch=float(np.abs(y - new.numpy()).max()))))
np.save(out + ".in.npy", x.numpy()); np.save(out + ".out.npy", new.numpy())
