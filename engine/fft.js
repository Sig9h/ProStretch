// fft.js — FFT of a real sequence (length N a power of two, N ≥ 16)
//
// Interface ("packed" format, N reals ↔ N reals):
//   packedForward(src, dst)  dst = [X0, X_{N/2}, re1, im1, re2, im2, ...], unnormalised DFT
//   packedInverse(spec, dst) unnormalised inverse (forward then inverse gives N × the original signal)
//   Both methods allow src and dst to be the same array.
//
// Method:
//   1. An N-point real transform becomes an M = N/2 point complex transform: even and odd samples are taken as real and imaginary parts,
//      then one O(M) "twist" pass separates the true spectrum (the standard even/odd split).
//   2. The M-point complex transform is an in-place radix-4 butterfly (two radix-2 stages merged: a quarter fewer multiplies, half the passes over memory);
//      when log2(M) is odd, one radix-2 stage without twiddles runs first.
//   3. The input is written into the work array in bit-reversed order while loading, so there is no separate permutation.
//   4. The inverse reuses the forward transform: swap real and imaginary parts, transform forward, which equals the conjugate transform.
// Works on a double-precision array internally (faster than repeatedly rounding in a Float32Array, and more accurate).
export class FastFFT {
  constructor(n) {
    if (!(n >= 16) || (n & (n - 1)) !== 0) throw new Error("FastFFT: size must be a power of two >= 16, got " + n);
    this.N = n;
    const M = this.M = n >> 1, bits = Math.round(Math.log2(M));

    this.rev = new Uint32Array(M);
    for (let i = 0; i < M; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
      this.rev[i] = r;
    }

    // twiddle factors for each radix-4 stage: 6 numbers per k [w1r, w1i, w2r, w2i, w3r, w3i], w = e^{−2πi·k/(4h)}
    this.oddStages = (bits & 1) === 1;
    this.stages = [];
    for (let h = this.oddStages ? 2 : 1; 4 * h <= M; h *= 4) {
      const tw = new Float64Array(6 * h);
      for (let k = 0; k < h; k++) {
        const a = (-2 * Math.PI * k) / (4 * h);
        tw[6 * k] = Math.cos(a); tw[6 * k + 1] = Math.sin(a);
        tw[6 * k + 2] = Math.cos(2 * a); tw[6 * k + 3] = Math.sin(2 * a);
        tw[6 * k + 4] = Math.cos(3 * a); tw[6 * k + 5] = Math.sin(3 * a);
      }
      this.stages.push({ h, tw });
    }

    // real ↔ complex twist factors e^{−2πi·k/N}
    this.twistCos = new Float64Array(M);
    this.twistSin = new Float64Array(M);
    for (let k = 0; k < M; k++) {
      this.twistCos[k] = Math.cos((2 * Math.PI * k) / n);
      this.twistSin[k] = Math.sin((2 * Math.PI * k) / n);
    }
    this.zr = new Float64Array(M);
    this.zi = new Float64Array(M);
  }

  /** M-point complex forward transform (e^{−i} convention), in place; the input must already be in bit-reversed order */
  _transform(re, im) {
    const M = this.M;
    if (this.oddStages) {
      for (let i = 0; i < M; i += 2) {
        const ar = re[i], ai = im[i], br = re[i + 1], bi = im[i + 1];
        re[i] = ar + br; im[i] = ai + bi;
        re[i + 1] = ar - br; im[i + 1] = ai - bi;
      }
    }
    const stages = this.stages;
    for (let s = 0; s < stages.length; s++) {
      const h = stages[s].h, tw = stages[s].tw, block = 4 * h;
      for (let base = 0; base < M; base += block) {
        for (let k = 0, t = 0; k < h; k++, t += 6) {
          const i0 = base + k, i1 = i0 + h, i2 = i1 + h, i3 = i2 + h;
          const w1r = tw[t], w1i = tw[t + 1], w2r = tw[t + 2], w2i = tw[t + 3], w3r = tw[t + 4], w3i = tw[t + 5];
          const x1r = re[i1], x1i = im[i1], x2r = re[i2], x2i = im[i2], x3r = re[i3], x3i = im[i3];
          const t1r = x1r * w2r - x1i * w2i, t1i = x1r * w2i + x1i * w2r;
          const t2r = x2r * w1r - x2i * w1i, t2i = x2r * w1i + x2i * w1r;
          const t3r = x3r * w3r - x3i * w3i, t3i = x3r * w3i + x3i * w3r;
          const x0r = re[i0], x0i = im[i0];
          const a0r = x0r + t1r, a0i = x0i + t1i, a1r = x0r - t1r, a1i = x0i - t1i;
          const b0r = t2r + t3r, b0i = t2i + t3i, b1r = t2r - t3r, b1i = t2i - t3i;
          re[i0] = a0r + b0r; im[i0] = a0i + b0i;
          re[i2] = a0r - b0r; im[i2] = a0i - b0i;
          re[i1] = a1r + b1i; im[i1] = a1i - b1r;      // + (−i)·b1
          re[i3] = a1r - b1i; im[i3] = a1i + b1r;
        }
      }
    }
  }

  packedForward(src, dst) {
    const M = this.M, rev = this.rev, zr = this.zr, zi = this.zi;
    for (let i = 0; i < M; i++) { const j = rev[i] << 1; zr[i] = src[j]; zi[i] = src[j + 1]; }
    this._transform(zr, zi);
    // Z = E + i·O (E, O are the spectra of the even and odd samples); X[k] = E[k] + e^{−2πik/N}·O[k]
    const c = this.twistCos, s = this.twistSin;
    // bins k and M−k use the same pair of Z values and their twist factors differ only in sign: computing them in pairs halves the multiplies
    const z0r = zr[0], z0i = zi[0], half = M >> 1;
    dst[0] = z0r + z0i;
    dst[1] = z0r - z0i;
    for (let k = 1; k < half; k++) {
      const m = M - k;
      const ur = zr[k], ui = zi[k], vr = zr[m], vi = zi[m];
      const er = 0.5 * (ur + vr), ei = 0.5 * (ui - vi);
      const or = 0.5 * (ui + vi), oi = 0.5 * (vr - ur);
      const a = c[k] * or + s[k] * oi, b = c[k] * oi - s[k] * or;
      dst[2 * k] = er + a; dst[2 * k + 1] = ei + b;
      dst[2 * m] = er - a; dst[2 * m + 1] = b - ei;
    }
    // k = M/2 pairs with itself: E = Re Z, O = Im Z, the twist factor is −i
    dst[2 * half] = zr[half];
    dst[2 * half + 1] = -zi[half];
  }

  packedInverse(spec, dst) {
    const M = this.M, rev = this.rev, zr = this.zr, zi = this.zi;
    const c = this.twistCos, s = this.twistSin;
    // recover Z = E + i·O from X and write it straight into its bit-reversed position
    const x0 = spec[0], xm = spec[1], e0 = 0.5 * (x0 + xm);
    zr[0] = e0;
    zi[0] = x0 - e0;
    const half = M >> 1;
    for (let k = 1; k < half; k++) {
      const m = M - k;
      const kr = spec[2 * k], ki = spec[2 * k + 1], mr = spec[2 * m], mi = spec[2 * m + 1];
      const er = 0.5 * (kr + mr), ei = 0.5 * (ki - mi), dr = 0.5 * (kr - mr), di = 0.5 * (ki + mi);
      const or = dr * c[k] - di * s[k], oi = dr * s[k] + di * c[k];
      const j = rev[k], jm = rev[m];
      zr[j] = er - oi; zi[j] = ei + or;
      zr[jm] = er + oi; zi[jm] = or - ei;
    }
    { const j = rev[half]; zr[j] = spec[2 * half]; zi[j] = -spec[2 * half + 1]; }
    this._transform(zi, zr);           // swap real / imaginary, then the forward transform = the inverse transform
    for (let i = 0; i < M; i++) { dst[2 * i] = 2 * zr[i]; dst[2 * i + 1] = 2 * zi[i]; }
  }
}
