# A minimal stand-in for librosa.filters.mel (Slaney scale, Slaney normalisation, like librosa's defaults), condensed from librosa 0.10's own code
# (librosa/filters.py: mel; librosa/core/convert.py: hz_to_mel, mel_to_hz). The Slaney mel scale comes from M. Slaney's Auditory Toolbox (1998).
# librosa is used under its licence:
#   ISC License
#   Copyright (c) 2013--2023, librosa development team.
#
#   Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above
#   copyright notice and this permission notice appear in all copies.
#
#   THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
#   MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
#   WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
#   OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
import numpy as np
def _hz_to_mel(f):
    f = np.asanyarray(f, dtype=float); m = f / (200.0 / 3)
    min_log_hz = 1000.0; min_log_mel = min_log_hz / (200.0 / 3); logstep = np.log(6.4) / 27.0
    return np.where(f >= min_log_hz, min_log_mel + np.log(np.maximum(f, 1e-10) / min_log_hz) / logstep, m)
def _mel_to_hz(m):
    m = np.asanyarray(m, dtype=float); f = m * (200.0 / 3)
    min_log_hz = 1000.0; min_log_mel = min_log_hz / (200.0 / 3); logstep = np.log(6.4) / 27.0
    return np.where(m >= min_log_mel, min_log_hz * np.exp(logstep * (m - min_log_mel)), f)
def mel(*, sr, n_fft, n_mels=128, fmin=0.0, fmax=None, htk=False, norm="slaney", dtype=np.float32):
    assert not htk
    fmax = sr / 2 if fmax is None else fmax
    w = np.zeros((n_mels, 1 + n_fft // 2), dtype=dtype)
    fft = np.fft.rfftfreq(n_fft, 1.0 / sr)
    mf = _mel_to_hz(np.linspace(_hz_to_mel(fmin), _hz_to_mel(fmax), n_mels + 2))
    fd = np.diff(mf); ramps = np.subtract.outer(mf, fft)
    for i in range(n_mels):
        w[i] = np.maximum(0, np.minimum(-ramps[i] / fd[i], ramps[i + 2] / fd[i + 1]))
    if norm == "slaney": w *= (2.0 / (mf[2:n_mels + 2] - mf[:n_mels]))[:, None]
    return w
