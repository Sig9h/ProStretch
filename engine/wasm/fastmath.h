// fastmath.h — math functions without libc (wasm32-freestanding has no libm)
//
// Two kinds:
//   · called per bin every frame (atan2, exp): single-precision polynomial approximations that can run four at a time with SIMD; error ~1e-7 (relative / radians),
//     below float's own resolution, so statistically indistinguishable from the standard library;
//   · called only at initialisation or a few hundred times per frame (sin/cos, log, double-precision exp): double-precision series, error < 1e-11.
#ifndef FASTMATH_H
#define FASTMATH_H
#include <stdint.h>

#define PI 3.14159265358979323846
#define TWO_PI 6.28318530717958647692
#define INV_TWO_PI 0.15915494309189533577
#define LN2 0.69314718055994530942

static inline double fm_floor(double x) { return __builtin_floor(x); }
static inline double fm_trunc(double x) { return __builtin_trunc(x); }
static inline float fm_sqrtf(float x) { return __builtin_sqrtf(x); }
static inline double fm_abs(double x) { return __builtin_fabs(x); }
static inline float fm_absf(float x) { return __builtin_fabsf(x); }
/** round half up (same as JS Math.round; wasm's own nearest rounds half to even) */
static inline double fm_round(double x) { return __builtin_floor(x + 0.5); }
/** wrap a phase to [−π, π] */
static inline double princarg(double x) { return x - TWO_PI * fm_round(x * INV_TWO_PI); }
static inline double fm_min(double a, double b) { return a < b ? a : b; }
static inline double fm_max(double a, double b) { return a > b ? a : b; }
static inline int imin(int a, int b) { return a < b ? a : b; }
static inline int imax(int a, int b) { return a > b ? a : b; }
static inline int iabs(int a) { return a < 0 ? -a : a; }

/** sin and cos for any angle. Wrap to [−π, π], then fold to [−π/2, π/2], then a Taylor series (up to x^19 / x^18). */
static inline void fm_sincos(double x, double* s, double* c) {
  x = princarg(x);
  double sign = 1;
  if (x > 0.5 * PI) { x = PI - x; sign = -1; }
  else if (x < -0.5 * PI) { x = -PI - x; sign = -1; }
  const double x2 = x * x;
  *s = x * (1 + x2 * (-1.0 / 6 + x2 * (1.0 / 120 + x2 * (-1.0 / 5040 + x2 * (1.0 / 362880 + x2 * (-1.0 / 39916800
       + x2 * (1.0 / 6227020800.0 + x2 * (-1.0 / 1307674368000.0 + x2 * (1.0 / 355687428096000.0
       + x2 * (-1.0 / 121645100408832000.0))))))))));
  *c = sign * (1 + x2 * (-0.5 + x2 * (1.0 / 24 + x2 * (-1.0 / 720 + x2 * (1.0 / 40320 + x2 * (-1.0 / 3628800
       + x2 * (1.0 / 479001600 + x2 * (-1.0 / 87178291200.0 + x2 * (1.0 / 20922789888000.0
       + x2 * (-1.0 / 6402373705728000.0))))))))));
}
static inline double fm_cos(double x) { double s, c; fm_sincos(x, &s, &c); return c; }

/** natural log (x > 0). x = m·2^e, m ∈ [√½, √2); ln m = 2·atanh((m−1)/(m+1)), series up to f^17. */
static inline double fm_log(double x) {
  union { double d; uint64_t u; } v = { x };
  int e = (int)((v.u >> 52) & 0x7ff) - 1023;
  if (e == -1023) { v.d = x * 4503599627370496.0; e = (int)((v.u >> 52) & 0x7ff) - 1023 - 52; }   // subnormal numbers
  v.u = (v.u & 0x000fffffffffffffULL) | 0x3ff0000000000000ULL;
  double m = v.d;
  if (m > 1.4142135623730951) { m *= 0.5; e++; }
  const double f = (m - 1) / (m + 1), f2 = f * f;
  const double series = f * (2 + f2 * (2.0 / 3 + f2 * (2.0 / 5 + f2 * (2.0 / 7 + f2 * (2.0 / 9 + f2 * (2.0 / 11
                        + f2 * (2.0 / 13 + f2 * (2.0 / 15 + f2 * (2.0 / 17)))))))));
  return e * LN2 + series;
}

/** e^x (double). x = n·ln2 + r, |r| ≤ ln2/2; e^r by Taylor series up to r^13, then multiply by 2^n. */
static inline double fm_exp(double x) {
  if (x < -700) return 0;
  if (x > 700) x = 700;
  const double n = fm_round(x * (1 / LN2)), r = x - n * LN2;
  const double p = 1 + r * (1 + r * (0.5 + r * (1.0 / 6 + r * (1.0 / 24 + r * (1.0 / 120 + r * (1.0 / 720
                   + r * (1.0 / 5040 + r * (1.0 / 40320 + r * (1.0 / 362880 + r * (1.0 / 3628800
                   + r * (1.0 / 39916800 + r * (1.0 / 479001600 + r * (1.0 / 6227020800.0)))))))))))));
  union { double d; uint64_t u; } scale;
  scale.u = (uint64_t)((int64_t)n + 1023) << 52;
  return p * scale.d;
}

/** e^x (single, |x| < 80). The same decomposition, series up to r^7: relative error ~1e-7. Written branch-free so loops can auto-vectorise it. */
static inline float fm_expf(float x) {
  const float n = __builtin_floorf(x * 1.44269504f + 0.5f);
  const float r = (x - n * 0.693145752f) - n * 1.42860677e-6f;      // ln2 split into high and low parts to reduce rounding
  const float p = 1 + r * (1 + r * (0.5f + r * (0.166666667f + r * (0.0416666667f + r * (0.00833333333f
                  + r * (0.00138888889f + r * 0.000198412698f))))));
  union { float f; uint32_t u; } scale;
  scale.u = (uint32_t)((int32_t)n + 127) << 23;
  return p * scale.f;
}

/**
 * atan2 (single). a = min(|x|,|y|) / max(|x|,|y|) ∈ [0,1], atan(a) = a·P(a²), P a degree-8 polynomial
 * (coefficients from `node engine/wasm/gen-atan.mjs 8`, max error 1e-7 rad in single precision), then folded back by quadrant.
 */
#define ATAN_C0 0.9999999818f
#define ATAN_C1 -0.3333303671f
#define ATAN_C2 0.1999187203f
#define ATAN_C3 -0.1419779780f
#define ATAN_C4 0.1061837064f
#define ATAN_C5 -0.07456854842f
#define ATAN_C6 0.04213762377f
#define ATAN_C7 -0.01573124923f
#define ATAN_C8 0.002766283528f
static inline float fm_atan2f(float y, float x) {
  const float ax = fm_absf(x), ay = fm_absf(y);
  const float hi = ax > ay ? ax : ay, lo = ax > ay ? ay : ax;
  const float a = hi > 0 ? lo / hi : 0, s = a * a;
  float r = a * (ATAN_C0 + s * (ATAN_C1 + s * (ATAN_C2 + s * (ATAN_C3 + s * (ATAN_C4 + s * (ATAN_C5
            + s * (ATAN_C6 + s * (ATAN_C7 + s * ATAN_C8))))))));
  if (ay > ax) r = 1.57079632679f - r;
  if (x < 0) r = 3.14159265359f - r;
  return y < 0 ? -r : r;
}

#endif
