# mem.py <model.onnx> — runs it once with ONNX Runtime (single thread): time, peak process memory, and how far it is from the reference output.
#   The same folder must hold <model name>.in.npy (input) and <model name>.out.npy (reference output); half-precision models with _fp16 in the name share these two files with the full-precision ones.
import sys, resource, numpy as np, onnxruntime as ort, time
so = ort.SessionOptions(); so.intra_op_num_threads = 1
s = ort.InferenceSession(sys.argv[1], so, providers=["CPUExecutionProvider"]); x = np.load(sys.argv[1].replace("_fp16", "") + ".in.npy"); ref = np.load(sys.argv[1].replace("_fp16", "") + ".out.npy")
i = s.get_inputs()[0]; x = x.astype(np.float16 if "16" in i.type else np.float32)
t = time.time(); y = s.run(None, {i.name: x})[0]; t = time.time() - t
peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == "darwin" else 1024)       # the peak comes in bytes on macOS, in kilobytes on Linux
print(sys.argv[1].split("/")[-1], "fwd", round(t, 2), "s  rss", round(peak / 1e6), "MB  maxdiff", float(np.abs(y.astype(np.float32) - ref).max()), " rel rms err", float(np.sqrt(((y.astype(np.float32) - ref) ** 2).mean() / (ref ** 2).mean())))
