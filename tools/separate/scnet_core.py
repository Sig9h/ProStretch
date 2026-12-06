# scnet_core.py — what export_scnet.py and export_coreml.py share: loading an SCNet checkpoint, the frame count for a chunk, and the "middle part of the network"
#   that both export (STFT / iSTFT stay outside; the rfft / irfft inside are replaced with matrix multiplications, which every export format has).
# Environment variables:
#   MSST=<dir>           the Music-Source-Separation-Training checkout (required)
#   SCNET_MODULE=<name>  the module of the model's class: models.scnet.separation when left out, models.scnet.scnet_tran for SCNet-Tran
#   CHUNK=<samples>      chunk length (the config's audio.chunk_size when left out)
import sys, os, math, importlib
sys.path.insert(0, os.environ["MSST"]); sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "stub"))
import torch
from collections import deque
from utils.settings import get_model_from_config

def load(mt, cfgp, ckpt):
    """→ (model with the checkpoint's weights, its config, the module that holds its FeatureConversion)"""
    sep = importlib.import_module(os.environ.get("SCNET_MODULE", "models.scnet.separation"))
    model, cfg = get_model_from_config(mt, cfgp)
    sd = torch.load(ckpt, map_location="cpu", weights_only=True)
    for k in ("state", "state_dict"):
        if isinstance(sd, dict) and k in sd: sd = sd[k]
    model.load_state_dict(sd); model.eval()
    return model, cfg, sep

def frames(model, cfg):
    """→ (chunk length, zero padding at its end, frame count T): the padding is the one the model itself applies, and makes T even"""
    cs = int(os.environ.get("CHUNK", cfg.audio.chunk_size)); hop = model.hop_length
    pad = hop - cs % hop
    if (cs + pad) // hop % 2 == 0: pad += hop
    return cs, pad, (cs + pad) // hop + 1

def matrix_fft(T):
    """→ a replacement for FeatureConversion.forward in which the rfft / irfft (ortho) over T frames are matrix products"""
    K = T // 2 + 1
    n = torch.arange(T, dtype=torch.float64)[:, None]; k = torch.arange(K, dtype=torch.float64)[None]
    ang = 2 * math.pi * n * k / T
    FR = (torch.cos(ang) / math.sqrt(T)).float(); FI = (-torch.sin(ang) / math.sqrt(T)).float()        # rfft (ortho): X = x·FR + i·x·FI
    w = torch.full((K,), 2.0, dtype=torch.float64); w[0] = 1; w[-1] = 1                              # T is even: the first and last bins are counted only once
    IR = (w[:, None] * torch.cos(ang.T) / math.sqrt(T)).float(); II = (-w[:, None] * torch.sin(ang.T) / math.sqrt(T)).float(); II[-1] = 0; II[0] = 0
    def fc_forward(self, x):
        if self.inverse:
            c = self.channels // 2
            return torch.matmul(x[:, :c], IR) + torch.matmul(x[:, c:], II)
        return torch.cat([torch.matmul(x, FR), torch.matmul(x, FI)], dim=1)
    return fc_forward

# Core.forward is the middle of SCNet.forward (between STFT and iSTFT) as written in Music-Source-Separation-Training's models/scnet
# (MIT, Copyright (c) 2024 Roman Solovyev (ZFTurbo)), which follows the SCNet authors' code (https://github.com/starrytong/SCNet, MIT, Copyright (c) 2024 starrytong).
class Core(torch.nn.Module):
    def __init__(s, m): super().__init__(); s.m = m
    def forward(s, x):                       # x: (1, 4, n_fft/2 + 1, T) real / imaginary parts of the two stereo channels
        m = s.m; sk, ln, ol = deque(), deque(), deque()
        for sdl in m.encoder:
            x, a, b, c = sdl(x); sk.append(a); ln.append(b); ol.append(c)
        x = m.separation_net(x)
        for fu, su in m.decoder:
            x = fu(x, sk.pop()); x = su(x, ln.pop(), ol.pop())
        return x                              # (1, 4·sources, n_fft/2 + 1, T)

def example(model, T):
    """→ a random input of the shape the middle part takes"""
    return torch.randn(1, 4, model.stft_config["n_fft"] // 2 + 1, T) * 0.3
