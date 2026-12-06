// fft_impl.h — FFT of a real sequence (length N a power of two, N ≥ 16). Same algorithm and spectrum format as the JS fft.js.
//
// This is a "template": before including it, define REAL (float or double) and FFT_NAME(x) (adds a suffix to names),
// then FFT_TYPE (the struct name), and you get a set of functions in that precision. With FFT_SIMD defined, the single-precision build computes four butterflies at once with wasm SIMD.
//
// "Packed" spectrum format (N reals ↔ N reals): [X0, X_{N/2}, re1, im1, re2, im2, ...], unnormalised;
// forward then inverse gives N × the original signal. src and dst may be the same array.
//
// Method: an N-point real transform becomes an M = N/2 point complex transform (even / odd samples as real / imaginary parts), then one O(M) "twist" pass
// separates the true spectrum. The M-point complex transform is an in-place radix-4 butterfly; when log2(M) is odd, one radix-2 stage without twiddles runs first.
// The input is written into the work array in bit-reversed order while loading. Inverse = swap real and imaginary parts and transform forward.

#define FFT_MAX_STAGES 8
typedef struct {
  int N, M, oddStages, stageCount;
  int stageH[FFT_MAX_STAGES];
  REAL* stageTw[FFT_MAX_STAGES];      // 6 sections of h entries per stage: w1r, w1i, w2r, w2i, w3r, w3i, w = e^{−2πi·k/(4h)}
  uint32_t* rev;
  REAL *twistCos, *twistSin;          // e^{−2πi·k/N}
  REAL *zr, *zi;
} FFT_TYPE;

static void FFT_NAME(init)(FFT_TYPE* f, int n) {
  const int M = n >> 1;
  int bits = 0;
  while ((1 << bits) < M) bits++;
  f->N = n; f->M = M;
  f->rev = ALLOC(uint32_t, M);
  for (int i = 0; i < M; i++) {
    uint32_t r = 0;
    for (int b = 0; b < bits; b++) if (i & (1 << b)) r |= 1u << (bits - 1 - b);
    f->rev[i] = r;
  }
  f->oddStages = bits & 1;
  f->stageCount = 0;
  for (int h = f->oddStages ? 2 : 1; 4 * h <= M; h *= 4) {
    REAL* tw = ALLOC(REAL, 6 * h);
    for (int k = 0; k < h; k++) {
      const double a = (-TWO_PI * k) / (4.0 * h);
      for (int j = 0; j < 3; j++) {
        double s, c;
        fm_sincos((j == 0 ? 1 : j == 1 ? 2 : 3) * a, &s, &c);
        tw[2 * j * h + k] = (REAL)c;
        tw[(2 * j + 1) * h + k] = (REAL)s;
      }
    }
    f->stageH[f->stageCount] = h;
    f->stageTw[f->stageCount++] = tw;
  }
  f->twistCos = ALLOC(REAL, M); f->twistSin = ALLOC(REAL, M);
  for (int k = 0; k < M; k++) {
    double s, c;
    fm_sincos((TWO_PI * k) / n, &s, &c);
    f->twistCos[k] = (REAL)c; f->twistSin[k] = (REAL)s;
  }
  f->zr = ALLOC(REAL, M); f->zi = ALLOC(REAL, M);
}

/**
 * M-point complex forward transform (e^{−i} convention), in place; the input must already be in bit-reversed order.
 * firstStageDone non-zero = the caller has already done the twiddle-free radix-2 stage (only exists when oddStages).
 */
static void FFT_NAME(transform)(const FFT_TYPE* f, REAL* restrict re, REAL* restrict im, int firstStageDone) {
  const int M = f->M;
  if (f->oddStages && !firstStageDone) {
    for (int i = 0; i < M; i += 2) {
      const REAL ar = re[i], ai = im[i], br = re[i + 1], bi = im[i + 1];
      re[i] = ar + br; im[i] = ai + bi;
      re[i + 1] = ar - br; im[i + 1] = ai - bi;
    }
  }
  for (int s = 0; s < f->stageCount; s++) {
    const int h = f->stageH[s], block = 4 * h;
    const REAL* tw = f->stageTw[s];
    const REAL *w1r = tw, *w1i = tw + h, *w2r = tw + 2 * h, *w2i = tw + 3 * h, *w3r = tw + 4 * h, *w3i = tw + 5 * h;
    for (int base = 0; base < M; base += block) {
      REAL *re0 = re + base, *re1 = re0 + h, *re2 = re1 + h, *re3 = re2 + h;
      REAL *im0 = im + base, *im1 = im0 + h, *im2 = im1 + h, *im3 = im2 + h;
      int k = 0;
#ifdef FFT_SIMD
      for (; k + 4 <= h; k += 4) {
        const v128_t x1r = wasm_v128_load(re1 + k), x1i = wasm_v128_load(im1 + k);
        const v128_t x2r = wasm_v128_load(re2 + k), x2i = wasm_v128_load(im2 + k);
        const v128_t x3r = wasm_v128_load(re3 + k), x3i = wasm_v128_load(im3 + k);
        const v128_t a2r = wasm_v128_load(w2r + k), a2i = wasm_v128_load(w2i + k);
        const v128_t a1r = wasm_v128_load(w1r + k), a1i = wasm_v128_load(w1i + k);
        const v128_t a3r = wasm_v128_load(w3r + k), a3i = wasm_v128_load(w3i + k);
        const v128_t t1r = wasm_f32x4_sub(wasm_f32x4_mul(x1r, a2r), wasm_f32x4_mul(x1i, a2i));
        const v128_t t1i = wasm_f32x4_add(wasm_f32x4_mul(x1r, a2i), wasm_f32x4_mul(x1i, a2r));
        const v128_t t2r = wasm_f32x4_sub(wasm_f32x4_mul(x2r, a1r), wasm_f32x4_mul(x2i, a1i));
        const v128_t t2i = wasm_f32x4_add(wasm_f32x4_mul(x2r, a1i), wasm_f32x4_mul(x2i, a1r));
        const v128_t t3r = wasm_f32x4_sub(wasm_f32x4_mul(x3r, a3r), wasm_f32x4_mul(x3i, a3i));
        const v128_t t3i = wasm_f32x4_add(wasm_f32x4_mul(x3r, a3i), wasm_f32x4_mul(x3i, a3r));
        const v128_t x0r = wasm_v128_load(re0 + k), x0i = wasm_v128_load(im0 + k);
        const v128_t a0r = wasm_f32x4_add(x0r, t1r), a0i = wasm_f32x4_add(x0i, t1i);
        const v128_t b0r = wasm_f32x4_add(t2r, t3r), b0i = wasm_f32x4_add(t2i, t3i);
        const v128_t c1r = wasm_f32x4_sub(x0r, t1r), c1i = wasm_f32x4_sub(x0i, t1i);
        const v128_t b1r = wasm_f32x4_sub(t2r, t3r), b1i = wasm_f32x4_sub(t2i, t3i);
        wasm_v128_store(re0 + k, wasm_f32x4_add(a0r, b0r)); wasm_v128_store(im0 + k, wasm_f32x4_add(a0i, b0i));
        wasm_v128_store(re2 + k, wasm_f32x4_sub(a0r, b0r)); wasm_v128_store(im2 + k, wasm_f32x4_sub(a0i, b0i));
        wasm_v128_store(re1 + k, wasm_f32x4_add(c1r, b1i)); wasm_v128_store(im1 + k, wasm_f32x4_sub(c1i, b1r));
        wasm_v128_store(re3 + k, wasm_f32x4_sub(c1r, b1i)); wasm_v128_store(im3 + k, wasm_f32x4_add(c1i, b1r));
      }
#endif
      for (; k < h; k++) {
        const REAL x1r = re1[k], x1i = im1[k], x2r = re2[k], x2i = im2[k], x3r = re3[k], x3i = im3[k];
        const REAL t1r = x1r * w2r[k] - x1i * w2i[k], t1i = x1r * w2i[k] + x1i * w2r[k];
        const REAL t2r = x2r * w1r[k] - x2i * w1i[k], t2i = x2r * w1i[k] + x2i * w1r[k];
        const REAL t3r = x3r * w3r[k] - x3i * w3i[k], t3i = x3r * w3i[k] + x3i * w3r[k];
        const REAL x0r = re0[k], x0i = im0[k];
        const REAL a0r = x0r + t1r, a0i = x0i + t1i, a1r = x0r - t1r, a1i = x0i - t1i;
        const REAL b0r = t2r + t3r, b0i = t2i + t3i, b1r = t2r - t3r, b1i = t2i - t3i;
        re0[k] = a0r + b0r; im0[k] = a0i + b0i;
        re2[k] = a0r - b0r; im2[k] = a0i - b0i;
        re1[k] = a1r + b1i; im1[k] = a1i - b1r;      // + (−i)·b1
        re3[k] = a1r - b1i; im3[k] = a1i + b1r;
      }
    }
  }
}

static void FFT_NAME(forward)(const FFT_TYPE* f, const REAL* src, REAL* dst) {
  const int M = f->M, half = M >> 1;
  const uint32_t* rev = f->rev;
  REAL *zr = f->zr, *zi = f->zi;
  if (f->oddStages) {
    // do the first radix-2 stage while loading (saves one pass): neighbours in bit-reversed order are half the sequence apart in the original order
    for (int i = 0; i < M; i += 2) {
      const uint32_t j = rev[i] << 1;
      const REAL ar = src[j], ai = src[j + 1], br = src[j + M], bi = src[j + M + 1];
      zr[i] = ar + br; zi[i] = ai + bi;
      zr[i + 1] = ar - br; zi[i + 1] = ai - bi;
    }
  } else {
    for (int i = 0; i < M; i++) { const uint32_t j = rev[i] << 1; zr[i] = src[j]; zi[i] = src[j + 1]; }
  }
  FFT_NAME(transform)(f, zr, zi, 1);
  // Z = E + i·O (E, O are the spectra of the even and odd samples); X[k] = E[k] + e^{−2πik/N}·O[k].
  // bins k and M−k use the same pair of Z values and their twist factors differ only in sign: computing them in pairs halves the multiplies
  const REAL *c = f->twistCos, *s = f->twistSin;
  const REAL z0r = zr[0], z0i = zi[0];
  dst[0] = z0r + z0i;
  dst[1] = z0r - z0i;
  int k = 1;
#ifdef FFT_SIMD
  for (; k < 4 && k < half; k++) {
    const int m = M - k;
    const REAL ur = zr[k], ui = zi[k], vr = zr[m], vi = zi[m];
    const REAL er = 0.5f * (ur + vr), ei = 0.5f * (ui - vi), or_ = 0.5f * (ui + vi), oi = 0.5f * (vr - ur);
    const REAL a = c[k] * or_ + s[k] * oi, b = c[k] * oi - s[k] * or_;
    dst[2 * k] = er + a; dst[2 * k + 1] = ei + b;
    dst[2 * m] = er - a; dst[2 * m + 1] = b - ei;
  }
  // four bins at a time: k…k+3 and their partners M−k…M−k−3 (the latter are reversed in memory, so they are flipped on load and on store)
#define FFT_REVERSE(x) wasm_i32x4_shuffle(x, x, 3, 2, 1, 0)
  const v128_t halfv = wasm_f32x4_splat(0.5f);
  for (; k + 4 <= half; k += 4) {
    const int m = M - k - 3;
    const v128_t ur = wasm_v128_load(zr + k), ui = wasm_v128_load(zi + k);
    const v128_t vr = FFT_REVERSE(wasm_v128_load(zr + m)), vi = FFT_REVERSE(wasm_v128_load(zi + m));
    const v128_t er = wasm_f32x4_mul(halfv, wasm_f32x4_add(ur, vr)), ei = wasm_f32x4_mul(halfv, wasm_f32x4_sub(ui, vi));
    const v128_t or_ = wasm_f32x4_mul(halfv, wasm_f32x4_add(ui, vi)), oi = wasm_f32x4_mul(halfv, wasm_f32x4_sub(vr, ur));
    const v128_t ck = wasm_v128_load(c + k), sk = wasm_v128_load(s + k);
    const v128_t a = wasm_f32x4_add(wasm_f32x4_mul(ck, or_), wasm_f32x4_mul(sk, oi));
    const v128_t b = wasm_f32x4_sub(wasm_f32x4_mul(ck, oi), wasm_f32x4_mul(sk, or_));
    const v128_t pr = wasm_f32x4_add(er, a), pi = wasm_f32x4_add(ei, b);
    const v128_t qr = FFT_REVERSE(wasm_f32x4_sub(er, a)), qi = FFT_REVERSE(wasm_f32x4_sub(b, ei));
    wasm_v128_store(dst + 2 * k, wasm_i32x4_shuffle(pr, pi, 0, 4, 1, 5));
    wasm_v128_store(dst + 2 * k + 4, wasm_i32x4_shuffle(pr, pi, 2, 6, 3, 7));
    wasm_v128_store(dst + 2 * m, wasm_i32x4_shuffle(qr, qi, 0, 4, 1, 5));
    wasm_v128_store(dst + 2 * m + 4, wasm_i32x4_shuffle(qr, qi, 2, 6, 3, 7));
  }
#undef FFT_REVERSE
#endif
  for (; k < half; k++) {
    const int m = M - k;
    const REAL ur = zr[k], ui = zi[k], vr = zr[m], vi = zi[m];
    const REAL er = (REAL)0.5 * (ur + vr), ei = (REAL)0.5 * (ui - vi);
    const REAL or_ = (REAL)0.5 * (ui + vi), oi = (REAL)0.5 * (vr - ur);
    const REAL a = c[k] * or_ + s[k] * oi, b = c[k] * oi - s[k] * or_;
    dst[2 * k] = er + a; dst[2 * k + 1] = ei + b;
    dst[2 * m] = er - a; dst[2 * m + 1] = b - ei;
  }
  // k = M/2 pairs with itself: E = Re Z, O = Im Z, the twist factor is −i
  dst[2 * half] = zr[half];
  dst[2 * half + 1] = -zi[half];
}

// (an instance may go without its inverse: the formant stage's double-precision grid transform only runs forward)
__attribute__((unused)) static void FFT_NAME(inverse)(const FFT_TYPE* f, const REAL* spec, REAL* dst) {
  const int M = f->M, half = M >> 1;
  const uint32_t* rev = f->rev;
  REAL *zr = f->zr, *zi = f->zi;
  const REAL *c = f->twistCos, *s = f->twistSin;
  // recover Z = E + i·O from X and write it straight into its bit-reversed position
  const REAL x0 = spec[0], xm = spec[1], e0 = (REAL)0.5 * (x0 + xm);
  zr[0] = e0;
  zi[0] = x0 - e0;
  for (int k = 1; k < half; k++) {
    const int m = M - k;
    const REAL kr = spec[2 * k], ki = spec[2 * k + 1], mr = spec[2 * m], mi = spec[2 * m + 1];
    const REAL er = (REAL)0.5 * (kr + mr), ei = (REAL)0.5 * (ki - mi), dr = (REAL)0.5 * (kr - mr), di = (REAL)0.5 * (ki + mi);
    const REAL or_ = dr * c[k] - di * s[k], oi = dr * s[k] + di * c[k];
    const uint32_t j = rev[k], jm = rev[m];
    zr[j] = er - oi; zi[j] = ei + or_;
    zr[jm] = er + oi; zi[jm] = or_ - ei;
  }
  { const uint32_t j = rev[half]; zr[j] = spec[2 * half]; zi[j] = -spec[2 * half + 1]; }
  FFT_NAME(transform)(f, zi, zr, 0);       // swap real / imaginary, then the forward transform = the inverse transform
  int i = 0;
#ifdef FFT_SIMD
  for (; i + 4 <= M; i += 4) {
    const v128_t r = wasm_v128_load(zr + i), q = wasm_v128_load(zi + i);
    const v128_t r2 = wasm_f32x4_add(r, r), q2 = wasm_f32x4_add(q, q);
    wasm_v128_store(dst + 2 * i, wasm_i32x4_shuffle(r2, q2, 0, 4, 1, 5));
    wasm_v128_store(dst + 2 * i + 4, wasm_i32x4_shuffle(r2, q2, 2, 6, 3, 7));
  }
#endif
  for (; i < M; i++) { dst[2 * i] = 2 * zr[i]; dst[2 * i + 1] = 2 * zi[i]; }
}
