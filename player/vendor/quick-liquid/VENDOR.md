# quick-liquid (vendored)

- Source: https://github.com/amarnath3003/quickLiquid, npm `quick-liquid` 0.1.2 (MIT, see LICENSE)
- What is here: only the glass engine (`dist/chunk-4TLGP4GF.mjs` from the npm package, exported via `quick-liquid/core`),
  copied as-is with the source-map comment removed. The animation helpers and React bindings are not included.
- Exports: `LiquidGlassEngine`, `DEFAULT_CONFIG`, `MATERIAL_PRESETS`.
- Why this one: framework-free, zero dependencies, refraction via an SVG displacement map in `backdrop-filter`
  (compositor work only, no per-frame JS, no WebGL context, no page snapshots), maps cached and shared by size.
  Chromium gets real refraction; Safari / Firefox get its CSS fallback (blur + tint + rim light + sheen).
- Checked before vendoring: no network calls, no eval / new Function, no storage access.
