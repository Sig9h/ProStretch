# export_spec.py <htdemucs|bs_roformer|mel_band_roformer> <config> <ckpt> <out.onnx> — exports RoFormer / HTDemucs as "spectrum in, spectrum out" ONNX.
#
# Conventions (the same as SCNet's, with two additions: the window and layout may differ; HTDemucs also has a "waveform" branch):
#   input  spec (1, 4, F, T): channel = stereo channel×2 + (real 0 / imaginary 1)        [+ wave (1, 2, chunk), HTDemucs only]
#   output out  (1, sources×4, F, T): channel = source×4 + stereo channel×2 + (real / imaginary) [+ wave_out (1, sources×2, chunk)]
#   each source = iSTFT(its 4 channels in out) + its 2 channels in wave_out
# STFT parameters (written into the model source's JSON, see the line printed at the end of the script):
#   layout "center" (RoFormer): hann window, not normalised, half a window of mirror padding at both ends, T = chunk / hop + 1, F = nfft/2 + 1
#   layout "demucs" (HTDemucs): hann window, normalised; first mirror-pad 3hop/2 on the left and 3hop/2 + (le·hop − chunk) on the right, then as usual, dropping 2 frames at each end and the highest bin,
#                               T = le = ceil(chunk / hop), F = nfft/2
# After exporting, a real torch.stft / istft is run through this convention and compared with the original model's forward (only floating-point error should differ).
# Environment variables:
#   MSST=<dir>        the Music-Source-Separation-Training checkout (required)
#   CHUNK=<samples>   chunk length for the RoFormer models (132300 when left out); HTDemucs uses its own segment length
#   CLIP=<song.wav>   run the comparison on real audio (one chunk starting 10 s into a 44.1 kHz stereo file) instead of random noise
#   DUMP=<dir>        also write the reference data that codec-check.mjs and swift-check/main.swift read: x.f32 (the input chunk), spec.f32 (its torch.stft),
#                     out.f32 (the ONNX model's output), y.f32 (the whole PyTorch model's result) and, for HTDemucs, wave_out.f32 (the ONNX model's waveform branch)
# Credits: the HTDemucs stft / istft reproduce HTDemucs._spec / _ispec from Demucs (https://github.com/facebookresearch/demucs, MIT, Copyright (c) Meta Platforms, Inc.
# and affiliates). The RoFormer Core.forward restates BSRoformer.forward / MelBandRoformer.forward from https://github.com/lucidrains/BS-RoFormer (MIT, Copyright (c) 2023
# Phil Wang) as packaged in Music-Source-Separation-Training (MIT, Copyright (c) 2024 Roman Solovyev (ZFTurbo)). Licence texts: THIRD_PARTY_NOTICES.md.
import sys, os, time, math, json, types
sys.path.insert(0, os.environ["MSST"]); sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "stub"))
import torch, numpy as np, torch.nn.functional as F
from einops import rearrange, pack, unpack
mt, cfgp, ckpt, out = sys.argv[1:5]
from utils.settings import get_model_from_config
model, cfg = get_model_from_config(mt, cfgp)
if mt == "htdemucs":
    # Demucs's official weight packages store class names and arguments besides the weights (not pure data): give that class name an empty shell, take only the weights, and execute nothing from the package
    import fractions, numpy, _codecs
    mod = types.ModuleType("demucs.htdemucs"); mod.HTDemucs = type("HTDemucs", (), {}); mod.HTDemucs.__module__ = "demucs.htdemucs"
    sys.modules.setdefault("demucs", types.ModuleType("demucs")); sys.modules["demucs.htdemucs"] = mod
    import numpy._core.multiarray as _nm
    with torch.serialization.safe_globals([mod.HTDemucs, fractions.Fraction, numpy.dtype, (_nm.scalar, "numpy.core.multiarray.scalar"), _nm.scalar, _codecs.encode, type(numpy.dtype("float64"))]):
        sd = torch.load(ckpt, map_location="cpu", weights_only=True)
else:
    sd = torch.load(ckpt, map_location="cpu", weights_only=True)
for k in ("state", "state_dict"):
    if isinstance(sd, dict) and k in sd: sd = sd[k]
sd = {k: v.float() for k, v in sd.items()}
_k = model.load_state_dict(sd, strict=False); print("load: missing", len(_k.missing_keys), "unexpected", len(_k.unexpected_keys)); model.eval()
torch.backends.mha.set_fastpath_enabled(False)      # attention layers take a "fast path" at inference, whose operator cannot be exported; turning it off computes the same thing
sr = 44100

if mt == "htdemucs":
    cs = int(model.segment * model.samplerate); nfft, hop = model.nfft, model.hop_length; S = len(model.sources)
    le = math.ceil(cs / hop); Fq, T = nfft // 2, le; layout = dict(layout="demucs", window="hann", normalized=True)
    def stft(x):                                   # x (2, cs) → (1, 4, F, T)
        pad = hop // 2 * 3
        xp = F.pad(x[None], (pad, pad + le * hop - cs), mode="reflect")[0]
        z = torch.stft(xp, nfft, hop, window=torch.hann_window(nfft), win_length=nfft, normalized=True, center=True, return_complex=True, pad_mode="reflect")[:, :-1, 2:2 + le]
        return torch.view_as_real(z).permute(0, 3, 1, 2).reshape(1, 4, Fq, T)
    def istft(o):                                  # (S, 2, 2, F, T) → (S, 2, cs)
        z = torch.view_as_complex(o.permute(0, 1, 3, 4, 2).contiguous()); z = F.pad(F.pad(z, (0, 0, 0, 1)), (2, 2)); pad = hop // 2 * 3
        y = torch.istft(z.reshape(-1, Fq + 1, T + 4), nfft, hop, window=torch.hann_window(nfft), win_length=nfft, normalized=True, length=hop * le + 2 * pad, center=True)
        return y.reshape(S, 2, -1)[..., pad:pad + cs]
    class Core(torch.nn.Module):
        def __init__(s, m): super().__init__(); s.m = m
        def forward(s, spec, wave):
            m = s.m; box = {}
            m._spec = lambda mix: spec; m._magnitude = lambda z: z; m._mask = lambda z, x: x
            def ispec(z, length=None, scale=0): box["z"] = z; return torch.zeros(1, S, 2, cs)
            m._ispec = ispec
            xt = m.forward(wave)
            return box["z"].reshape(1, S * 4, Fq, T), xt.reshape(1, S * 2, cs)
    names_in, names_out = ["spec", "wave"], ["out", "wave_out"]
else:
    cs = int(os.environ.get("CHUNK", 132300)); kw = model.stft_kwargs; nfft, hop = kw["n_fft"], kw["hop_length"]; S = model.num_stems
    assert cs % hop == 0, "chunk must be a multiple of hop"
    Fq, T = nfft // 2 + 1, cs // hop + 1; layout = dict(layout="center", window="hann", normalized=bool(kw.get("normalized", False)))
    def stft(x):
        z = torch.stft(x, nfft, hop, window=torch.hann_window(kw["win_length"]), win_length=kw["win_length"], normalized=layout["normalized"], center=True, return_complex=True)
        return torch.view_as_real(z).permute(0, 3, 1, 2).reshape(1, 4, Fq, T)
    def istft(o):
        z = torch.view_as_complex(o.permute(0, 1, 3, 4, 2).contiguous())
        return torch.istft(z.reshape(-1, Fq, T), nfft, hop, window=torch.hann_window(kw["win_length"]), win_length=kw["win_length"], normalized=layout["normalized"], length=cs).reshape(S, 2, cs)
    class Core(torch.nn.Module):
        def __init__(s, m): super().__init__(); s.m = m
        def forward(s, spec):
            m = s.m
            st = spec.view(1, 2, 2, Fq, T).permute(0, 1, 3, 4, 2)                 # b s f t c
            st = rearrange(st, "b s f t c -> b (f s) t c")
            if mt == "mel_band_roformer": st = st[torch.arange(1)[..., None], m.freq_indices]       # the bins each mel band uses (bands overlap)
            x = rearrange(st, "b f t c -> b t (f c)")
            x = m.band_split(x)
            store = [None] * len(m.layers)
            for i, block in enumerate(m.layers):
                if len(block) == 3:
                    lin, tt, ft = block; x, ps = pack([x], "b * d"); x = lin(x); x, = unpack(x, ps, "b * d")
                else: tt, ft = block
                if getattr(m, "skip_connection", False):
                    for j in range(i): x = x + store[j]
                x = rearrange(x, "b t f d -> b f t d"); x, ps = pack([x], "* t d"); x = tt(x); x, = unpack(x, ps, "* t d")
                x = rearrange(x, "b f t d -> b t f d"); x, ps = pack([x], "* f d"); x = ft(x); x, = unpack(x, ps, "* f d")
                if getattr(m, "skip_connection", False): store[i] = x
            if hasattr(m, "final_norm"): x = m.final_norm(x)
            mask = torch.stack([fn(x) for fn in m.mask_estimators], dim=1)
            mask = rearrange(mask, "b n t (f c) -> b n f t c", c=2)
            sr_, si_ = st[:, None, ..., 0], st[:, None, ..., 1]
            re = sr_ * mask[..., 0] - si_ * mask[..., 1]; im = sr_ * mask[..., 1] + si_ * mask[..., 0]      # complex multiplication, split into real arithmetic (ONNX / Core ML have no complex numbers)
            if mt == "mel_band_roformer":
                # overlapping bands: the same bin is estimated once by each of several bands; add them up and divide by the count
                idx = m.freq_indices[None, None, :, None].expand(1, S, -1, T); n = Fq * 2
                denom = m.num_bands_per_freq.repeat_interleave(2)[None, None, :, None].clamp(min=1e-8) if m.num_bands_per_freq.shape[0] * 2 == n else None
                zr = torch.zeros(1, S, n, T).scatter_add(2, idx, re); zi = torch.zeros(1, S, n, T).scatter_add(2, idx, im)
                if denom is None: denom = torch.zeros(1, 1, n, 1).scatter_add(2, m.freq_indices[None, None, :, None], torch.ones(1, 1, m.freq_indices.shape[0], 1)).clamp(min=1e-8)
                re, im = zr / denom, zi / denom
            o = torch.stack([re, im], dim=-1)                                       # b n (f s) t c
            o = rearrange(o, "b n (f s) t c -> b (n s c) f t", s=2)
            if getattr(m, "zero_dc", False):                                        # these models zero the DC bin (they were trained that way)
                keep = torch.ones(1, 1, Fq, 1); keep[:, :, 0] = 0
                o = o * keep
            return o
    names_in, names_out = ["spec"], ["out"]

core = Core(model).eval()
x = torch.randn(2, cs) * 0.1
import soundfile as sf
if os.path.exists(os.environ.get("CLIP", "")):       # CLIP=<song.wav>: real audio in place of the noise
    a, fs = sf.read(os.environ["CLIP"], dtype="float32"); x = torch.from_numpy(a.T[:, 441000:441000 + cs].copy())
with torch.no_grad():
    t = time.time(); ref = model(x[None])[0]; t_ref = time.time() - t
    if ref.dim() == 2: ref = ref[None]
    spec = stft(x); ins = (spec, x[None]) if mt == "htdemucs" else (spec,)
    res = core(*ins); o = res[0] if isinstance(res, tuple) else res
    y = istft(o.reshape(S, 2, 2, Fq, T))
    if mt == "htdemucs": y = y + res[1].reshape(S, 2, cs)
    e = 10 * math.log10(float(((y - ref) ** 2).sum() / (ref ** 2).sum()) + 1e-20)
    print(json.dumps(dict(wrapper_vs_model_dB=round(e, 1), chunk=cs, F=Fq, T=T, sources=S, torch_fwd_s=round(t_ref, 2), xrt=round(cs / sr / t_ref, 2))))
    t = time.time()
    torch.onnx.export(core, ins, out, input_names=names_in, output_names=names_out, opset_version=17, dynamo=False)
print("exported in", round(time.time() - t, 1), "s", round(os.path.getsize(out) / 1e6, 1), "MB")
import onnxruntime as ort
from collections import Counter
import onnx
print("ops:", dict(Counter(nd.op_type for nd in onnx.load(out, load_external_data=False).graph.node).most_common(14)))
so = ort.SessionOptions(); so.intra_op_num_threads = 4
s = ort.InferenceSession(out, so, providers=["CPUExecutionProvider"]); feed = {n: v.numpy() for n, v in zip(names_in, ins)}
r = s.run(None, feed); t = time.time(); s.run(None, feed); dt = time.time() - t
o2 = torch.from_numpy(r[0]); y2 = istft(o2.reshape(S, 2, 2, Fq, T))
if mt == "htdemucs": y2 = y2 + torch.from_numpy(r[1]).reshape(S, 2, cs)
print(json.dumps(dict(onnx_vs_model_dB=round(10 * math.log10(float(((y2 - ref) ** 2).sum() / (ref ** 2).sum()) + 1e-20), 1), ort_cpu4_s=round(dt, 2), xrt=round(cs / sr / dt, 2))))
if os.environ.get("DUMP"):                             # DUMP=<dir>: the reference data for codec-check.mjs and swift-check/main.swift
    d = os.environ["DUMP"]; os.makedirs(d, exist_ok=True)
    x.numpy().tofile(d + "/x.f32"); spec.numpy().tofile(d + "/spec.f32"); r[0].tofile(d + "/out.f32"); ref.numpy().tofile(d + "/y.f32")
    if mt == "htdemucs": r[1].tofile(d + "/wave_out.f32")
print("catalog:", json.dumps(dict(family="spec", chunk=cs, nfft=nfft, hop=hop, bins=Fq, frames=T, wave=mt == "htdemucs", **layout)))
