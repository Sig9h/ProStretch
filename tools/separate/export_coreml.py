# export_coreml.py <model_type> <config> <ckpt> <out.mlpackage> [fp16|fp32] — converts the same part of the network (between STFT / iSTFT) to Core ML, for the iOS app.
# Like export_scnet.py, the rfft / irfft inside are replaced with matrix multiplications (that part is in scnet_core.py, shared by the two scripts;
# the MSST, SCNET_MODULE and CHUNK environment variables are described there).
import sys, os, time, math, json
import scnet_core
import torch, numpy as np
import coremltools as ct
# coremltools 9.0 fails when converting "an array of one element" to an integer (hit when the model computes with tensor shapes): take that element out first instead.
# _cast below is adapted from _cast in coremltools 9.0 (coremltools/converters/mil/frontend/torch/ops.py): it folds any known value to a constant (upstream also
# checks for non-replaceable variables and passes a value already of the target type through), reads that value from the first element of a one-element array,
# and drops the shape check. coremltools is used under its licence:
#   Copyright © 2020-2023, Apple Inc. All rights reserved.
#
#   Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:
#   1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
#   2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation
#      and/or other materials provided with the distribution.
#   3. Neither the name of the copyright holder(s) nor the names of any contributors may be used to endorse or promote products derived from this software
#      without specific prior written permission.
#
#   THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
#   WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR ANY
#   DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
#   LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
#   (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
from coremltools.converters.mil.frontend.torch import ops as _tops
from coremltools.converters.mil import Builder as _mb
def _cast(context, node, dtype, dtype_name):
    x = _tops._get_inputs(context, node, expected=1)[0]
    if x.val is not None:
        v = x.val.reshape(-1)[0] if isinstance(x.val, np.ndarray) else x.val
        res = _mb.const(val=dtype(v), name=node.name)
    elif len(x.shape) > 0:
        res = _mb.cast(x=_mb.squeeze(x=x, name=node.name + "_item"), dtype=dtype_name, name=node.name)
    else:
        res = _mb.cast(x=x, dtype=dtype_name, name=node.name)
    context.add(res, node.name)
_tops._cast = _cast
mt, cfgp, ckpt, out = sys.argv[1:5]; prec = sys.argv[5] if len(sys.argv) > 5 else "fp16"
model, cfg, sep = scnet_core.load(mt, cfgp, ckpt)
cs, pad, T = scnet_core.frames(model, cfg)
sep.FeatureConversion.forward = scnet_core.matrix_fft(T)
core = scnet_core.Core(model).eval()
x = scnet_core.example(model, T)
with torch.no_grad():
    ref = core(x).numpy(); traced = torch.jit.trace(core, x, check_trace=False)
t = time.time()
ml = ct.convert(traced, inputs=[ct.TensorType(name="spec", shape=x.shape, dtype=np.float32)], outputs=[ct.TensorType(name="out", dtype=np.float32)], convert_to="mlprogram",
                minimum_deployment_target=ct.target.iOS16, compute_precision=ct.precision.FLOAT16 if prec == "fp16" else ct.precision.FLOAT32)
ml.save(out)
size = sum(os.path.getsize(os.path.join(dp, f)) for dp, _, fs in os.walk(out) for f in fs)
print(json.dumps(dict(converted_s=round(time.time() - t, 1), size_MB=round(size / 1e6, 1), T=T, precision=prec)))
for units in ("ALL", "CPU_AND_GPU", "CPU_ONLY"):
    m2 = ct.models.MLModel(out, compute_units=getattr(ct.ComputeUnit, units))
    t = time.time(); y = m2.predict({"spec": x.numpy()})["out"]; first = time.time() - t; ts = []
    for _ in range(3): t = time.time(); m2.predict({"spec": x.numpy()}); ts.append(time.time() - t)
    err = float(np.sqrt(((y - ref) ** 2).mean() / (ref ** 2).mean()))
    print(json.dumps(dict(units=units, first_s=round(first, 2), run_s=round(min(ts), 3), xrt=round(cs / 44100 / min(ts), 1), rel_err_dB=round(20 * math.log10(err + 1e-12), 1))))
