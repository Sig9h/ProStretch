# bench.py <model_type> <config.yaml> <ckpt> <cpu|mps> <threads> [song.wav output-dir] — measures the time and memory a model takes for one chunk; given a song, it also separates it (half overlap).
#   CHUNK=<samples> changes the chunk length; the MSST environment variable points to the Music-Source-Separation-Training source.
import sys, time, resource, os, json
sys.path.insert(0, os.environ["MSST"]); sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "stub"))
import torch, numpy as np
mt, cfgp, ckpt, dev, th = sys.argv[1:6]
torch.set_num_threads(int(th))
from utils.settings import get_model_from_config
model, cfg = get_model_from_config(mt, cfgp)
sd = torch.load(ckpt, map_location="cpu", weights_only=True)
for k in ("state", "state_dict"):
    if isinstance(sd, dict) and k in sd: sd = sd[k]
missing = model.load_state_dict(sd, strict=False)
model.eval().to(dev)
n = sum(p.numel() for p in model.parameters())
cs = int(os.environ.get("CHUNK", cfg.audio.chunk_size)); sr = int(cfg.audio.get("sample_rate", 44100))
x = torch.randn(1, 2, cs, device=dev) * 0.1
def sync():
    if dev == "mps": torch.mps.synchronize()
ts = []
with torch.no_grad():
    for i in range(3):
        t = time.time(); y = model(x); sync(); ts.append(time.time() - t)
best = min(ts[1:])
peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == "darwin" else 1024)       # the peak comes in bytes on macOS, in kilobytes on Linux
res = dict(model=mt, ckpt=os.path.basename(ckpt), dev=dev, threads=int(th), params_M=round(n / 1e6, 2), chunk_s=round(cs / sr, 2), fwd_s=round(best, 3), first_s=round(ts[0], 3),
           xrt=round(cs / sr / best, 2), rss_MB=round(peak / 1e6), out=list(y.shape), instruments=list(cfg.training.instruments),
           missing=len(missing.missing_keys), unexpected=len(missing.unexpected_keys))
if dev == "mps": res["mps_MB"] = round(torch.mps.driver_allocated_memory() / 1e6)
print(json.dumps(res, ensure_ascii=False))
if len(sys.argv) > 7:
    import soundfile as sf
    mix, fs = sf.read(sys.argv[6], dtype="float32"); assert fs == sr
    mix = torch.from_numpy(mix.T.copy()); L = mix.shape[1]; hop = cs // 2          # half overlap, added with a triangular window
    win = torch.cat([torch.linspace(0, 1, hop), torch.linspace(1, 0, cs - hop)]).clamp_min(1e-3)
    acc = None; wsum = torch.zeros(L + cs); t = time.time(); nchunk = 0
    with torch.no_grad():
        for st in range(0, L, hop):
            seg = mix[:, st:st + cs]; n = seg.shape[1]
            if n < cs: seg = torch.nn.functional.pad(seg, (0, cs - n))
            y = model(seg[None].to(dev))[0].float().cpu(); nchunk += 1
            if y.dim() == 2: y = y[None]
            if acc is None: acc = torch.zeros(y.shape[0], 2, L + cs)
            acc[:, :, st:st + cs] += y * win; wsum[st:st + cs] += win
    sync(); dt = time.time() - t
    est = (acc / wsum.clamp_min(1e-3))[:, :, :L]
    names = list(cfg.training.instruments)[:est.shape[0]] if est.shape[0] > 1 else [cfg.training.get("target_instrument") or cfg.training.instruments[0]]
    out = {k: est[i].numpy() for i, k in enumerate(names)}
    if len(out) == 1: out["rest"] = (mix - est[0]).numpy()
    os.makedirs(sys.argv[7], exist_ok=True)
    for k, v in out.items(): sf.write(os.path.join(sys.argv[7], f"{k}.wav"), v.T, sr, subtype="PCM_16")
    print(json.dumps(dict(demix_clip_s=round(L / sr, 1), demix_s=round(dt, 2), xrt=round(L / sr / dt, 2), stems=list(out.keys()), chunks=nchunk)))
