// Generates the atan polynomial coefficients in fastmath.h: Chebyshev interpolation of atan(a)/a on s = a² ∈ [0,1], converted to an ordinary polynomial.
// Usage: node gen-atan.mjs [degree]      prints the coefficients and the maximum error when evaluated in single precision (radians)
//        fastmath.h uses degree 8 (node gen-atan.mjs 8); the default is 9
const D = +(process.argv[2] ?? 9), n = D + 1;
const f = (s) => (s === 0 ? 1 : Math.atan(Math.sqrt(s)) / Math.sqrt(s));
// interpolation coefficients at the Chebyshev nodes (interval [0,1] mapped to [−1,1])
const c = new Float64Array(n);
for (let j = 0; j < n; j++) { let acc = 0; for (let k = 0; k < n; k++) { const th = (Math.PI * (k + 0.5)) / n; acc += f(0.5 * (Math.cos(th) + 1)) * Math.cos(j * th); } c[j] = ((j === 0 ? 1 : 2) / n) * acc; }
// expand the Chebyshev polynomials T_j(2s−1) into polynomials in s
let Tprev = [1], Tcur = [-1, 2]; const poly = new Float64Array(n); poly[0] += c[0];
const addScaled = (T, w) => T.forEach((v, i) => (poly[i] += w * v));
if (n > 1) addScaled(Tcur, c[1]);
for (let j = 2; j < n; j++) { const next = new Array(j + 1).fill(0); Tcur.forEach((v, i) => { next[i] -= 2 * v; next[i + 1] += 4 * v; }); Tprev.forEach((v, i) => (next[i] -= v)); Tprev = Tcur; Tcur = next; addScaled(Tcur, c[j]); }
const fr = Math.fround; let worst = 0;
for (let i = 0; i <= 200000; i++) { const a = fr(i / 200000), s = fr(a * a); let p = fr(poly[D]); for (let j = D - 1; j >= 0; j--) p = fr(fr(p * s) + fr(poly[j])); worst = Math.max(worst, Math.abs(fr(p * a) - Math.atan(a))); }
console.log(`degree ${D}: largest single-precision error ${worst.toExponential(2)} rad`);
console.log(Array.from(poly).map((v) => v.toPrecision(10) + "f").join(", "));
