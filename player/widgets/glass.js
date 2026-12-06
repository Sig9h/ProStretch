// glass.js — real Liquid Glass: refracting glass for the control layer, using the quick-liquid engine (vendor/quick-liquid, MIT).
//
// Principle (done by the engine): from an element's size and corner radius, compute a "displacement map" (only the bevel around the edge; elements of the same size share one, computed once and cached),
// then put it into backdrop-filter via SVG feDisplacementMap, so the content behind bends at the edges like a slab of glass with thickness.
// After that every frame is done by the browser's compositor, with no JS, no WebGL and no screenshots, so what is behind (covers, the scrolling list) is live.
//   Chromium (Chrome on Android, Chrome / Edge on computers): full refraction
//   Safari / Firefox: no SVG filters referenced inside backdrop-filter, so they fall back to CSS glass (blur + tint + rim light + sheen)
//   Watch out for Safari (including every browser on iPhone and iPad, which are all WebKit): feature detection says url() is supported, but it cannot draw it,
//   and when backdrop-filter contains a part it cannot draw the whole declaration is dropped: not even the blur remains, and text behind the glass is perfectly sharp.
//   So on WebKit detection is not relied upon; CSS glass is used directly (refractionMode: "css").
//
// Saving resources:
//   - dispersion (refracting red, green and blue separately) is set very low: most elements take one displacement, not three;
//   - phones use medium-resolution maps (384), computers high resolution;
//   - no dynamic light following the mouse (that would need per-frame animation).
//   - the displacement map's blank margins are cropped (slimLens): the map is sent to the compositor with every frame, so a smaller one moves less data each frame.
//
// Each element's corner radius comes from its CSS variable --glass-r (different per screen size), reread when the window size changes.
// Reduce Transparency: the engine follows the media query itself; in the iOS app (WebKit has no such query) it also follows the system setting the app reports (followTransparency).
import { LiquidGlassEngine } from "../vendor/quick-liquid/quick-liquid.mjs";
import { DARK } from "../platform/theme.js";
import { REDUCE_TRANSPARENCY } from "../platform/transparency.js";

const COARSE = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
const UA = typeof navigator !== "undefined" ? navigator.userAgent : "";
/** WebKit: Safari on computers, and every browser on iPhone / iPad (iPadOS reports itself as a Mac by default; recognised by touch point count) */
export const IS_WEBKIT = /iP(hone|ad|od)/.test(UA) || (/Macintosh/.test(UA) && typeof navigator !== "undefined" && navigator.maxTouchPoints > 1)
  || (/AppleWebKit/.test(UA) && !/(Chrome|Chromium|Edg|OPR)\//.test(UA));
const engines = new Map();          // element → engine

// how solid the background of panels and menus is (0..1). ?sheettint=0.88 in the URL swaps in another value for comparison
const SHEET_TINT = (() => { const m = typeof location !== "undefined" && /[?&]sheettint=([\d.]+)/.exec(location.search); const v = m ? parseFloat(m[1]) : NaN; return v >= 0 && v <= 1 ? v : 0.62; })();
/** materials: Apple's glass thicknesses (thicker = more blur, more opaque, weaker refraction) */
const MATERIALS = {
  bar: { material: "regular", blur: 18, refractionStrength: 18, bezelWidth: 22, thickness: 16, tintOpacity: 0.2 },
  control: { material: "regular", blur: 14, refractionStrength: 16, bezelWidth: 18, thickness: 14, tintOpacity: 0.18 },
  toolbar: { material: "regular", blur: 20, refractionStrength: 20, bezelWidth: 26, thickness: 18, tintOpacity: 0.22 },
  // the quick panel (settings, formant: floating over the list and controls, full of text and switches): the background must be solid so covers and buttons behind it do not compete with the text
  // tint SHEET_TINT (0.62), blur 38: any more solid and it would not look like the same material as the top bar and player glass that let colour show through
  // (especially on iPhone, where all glass is just blur + tint and thickness is the only difference). The larger blur smears text behind into patches of colour, so it does not compete with the panel's text
  popover: { material: "thick", blur: 38, refractionStrength: 14, bezelWidth: 22, thickness: 16, tintOpacity: SHEET_TINT },
  // loupe: stronger edge refraction and a more opaque base (the lens shows the magnified waveform, so the original bars behind must be subdued)
  loupe: { material: "clear", blur: 12, refractionStrength: 26, bezelWidth: 18, thickness: 20, tintOpacity: 0.62 },
};

function radiusOf(el) {
  // --glass-r may be an expression (the bottom dock's radius = screen radius − margin); the variable reads back as the raw string, so read the computed border-radius instead
  // (the engine writes the radius into the element's inline style; remove it before reading, or the old value keeps being read after the screen changes)
  const cs = getComputedStyle(el), raw = cs.getPropertyValue("--glass-r").trim();
  let v = parseFloat(raw);
  if (!/^[\d.]+px$/.test(raw)) {
    const inline = el.style.borderRadius; el.style.borderRadius = "";
    v = parseFloat(cs.borderTopLeftRadius); el.style.borderRadius = inline;
  }
  return Number.isFinite(v) ? v : 24;
}

// the Appearance setting changed (or the system switched while on "auto"): switch every piece of glass to the matching dark / light (setConfig replaces the whole set, so pass the existing config along)
DARK.addEventListener("change", () => {
  const appearance = DARK.matches ? "dark" : "light";
  for (const e of engines.values()) { try { e.setConfig({ ...e.overrides, appearance }); } catch { /* this one is already gone */ } }
});
/** add liquid glass to an element. kind: bar / control / toolbar / popover / loupe */
export function glassify(el, kind = "control", extra = {}) {
  if (!el || engines.has(el)) return null;
  try {
    const engine = new LiquidGlassEngine(el, {
      ...MATERIALS[kind],
      borderRadius: radiusOf(el),
      quality: COARSE ? "medium" : "high",
      chromaticAberration: 0.12,
      lightAngle: -45,                           // light comes from the top left (evenLight stretches the angle to the element's shape, so -45° points exactly at the top-left corner)
      ...(IS_WEBKIT ? { refractionMode: "css" } : {}),
      elevation: kind === "loupe" ? 1.4 : 0.8,
      edgeHighlight: 0.85,
      // 0 = no "wide light band" (the engine draws highlights and dark rims in a ring at bezel × 0.45 from the edge): its inner edge is a visible rounded line,
      // which makes the glass look like "a solid panel set inside it", so it is removed. The thin highlight around the edge (edgeHighlight) remains
      specularStrength: 0,
      appearance: DARK.matches ? "dark" : "light",     // dark / light follows the Appearance setting (the engine's own auto only looks at the system)
      ...extra,
    });
    evenLight(engine);
    slimLens(engine);
    if (REDUCE_TRANSPARENCY) followTransparency(engine);
    el.classList.add("ql-on");
    engines.set(el, engine);
    return engine;
  } catch (err) {
    console.warn("liquid glass:", err);       // on error keep the CSS glass; nothing breaks
    return null;
  }
}

/**
 * This element is about to animate its size for ms milliseconds: the engine should not re-layout along with it meanwhile.
 * Each time the engine sees a size change it recomputes the highlight gradient and swaps the mask (every frame of the animation, which makes it stutter);
 * its layers fill the element anyway and follow the box by themselves. So lay out once at the animation's largest size, and once more at the final size when it ends.
 */
export function freezeGlass(el, ms, size = null) {
  const e = engines.get(el);
  if (!e || typeof e.onResize !== "function") return;
  if (!e.__onResize) e.__onResize = e.onResize;
  if (size) { e.lastW = size.w; e.lastH = size.h; try { e.sizeLight(); e.updateRings(); } catch { /* if it cannot be laid out, never mind: it is laid out again after the animation */ } }
  e.onResize = () => {};
  clearTimeout(e.__thaw);
  e.__thaw = setTimeout(() => { e.onResize = e.__onResize; e.__onResize = null; e.lastW = -1; try { e.onResize(); } catch { /* the element is already gone */ } }, ms);
}

/**
 * Let the edge highlight fade along the whole edge instead of breaking in the middle.
 * The engine's highlight is a gradient "by angle" (centred on the element, one lobe bright towards the light and one opposite), then clipped to a ring at the edge.
 * That is fine for nearly square elements; on wide, flat capsules (top bar, playback controls, dock), seen from the centre, a short stretch in the middle of the top edge spans most of the angle range,
 * so the highlight switches from bright to dark abruptly in the middle and looks cut (left half lit, right half not).
 * Here the gradient is rotated as if for a square, then squashed to the element's aspect ratio: the angle follows the shape, lit from the top left and dimming gradually along the top and left edges to the opposite corner.
 * The engine's files are not modified; only two methods on this engine instance are replaced (the same two the engine calls when it re-lays out or resizes)
 */
function evenLight(engine) {
  if (typeof engine.sizeLight !== "function" || typeof engine.updateRings !== "function") return;
  const sizeLight = engine.sizeLight.bind(engine);
  engine.sizeLight = function () {
    sizeLight();
    const side = Math.ceil(Math.max(this.lastW, this.lastH) * Math.SQRT2) + 4;      // a square, which still covers the element at any angle once rotated and squashed
    for (const disk of [this.rimDisk, this.sheenDisk]) if (disk) { disk.style.width = `${side}px`; disk.style.height = `${side}px`; }
  };
  engine.updateRings = function () {
    const m = Math.max(1, this.lastW, this.lastH);
    const t = `translate(-50%,-50%) scale(${(this.lastW / m || 1).toFixed(4)}, ${(this.lastH / m || 1).toFixed(4)}) rotate(${this.currentAngle}deg)`;
    for (const disk of [this.rimDisk, this.sheenDisk]) if (disk) disk.style.transform = t;
    const opacity = String(this.reduceTransparency() ? 0 : 0.82 + 0.18 * (this.currentHoverGlow || 0));
    if (this.rimLayer) this.rimLayer.style.opacity = opacity;
    if (this.sheenLayer) this.sheenLayer.style.opacity = opacity;
  };
  engine.sizeLight(); engine.updateRings();
}

/**
 * Reduce Transparency in the iOS app: the engine's own check only reads the prefers-reduced-transparency media query, which WebKit does not have,
 * so here the system setting reported by the app (platform/transparency.js) counts as well. When on, the engine draws the glass as it does where the media query matches:
 * a solid base colour, no blur and no highlights.
 * The engine's files are not modified; only this check on this engine instance is replaced (like evenLight), and only in the iOS app.
 */
function followTransparency(engine) {
  if (typeof engine.reduceTransparency !== "function") return;
  const own = engine.reduceTransparency.bind(engine);
  engine.reduceTransparency = function () { return own() || (this.cfg.respectPreferences !== false && REDUCE_TRANSPARENCY.matches); };
  if (REDUCE_TRANSPARENCY.matches) redrawTransparency(engine);      // the engine drew its layers while being created, before this check was replaced
}
/** redo what depends on Reduce Transparency: the base colour and highlights now, the lens (blur) with the engine's next re-layout */
function redrawTransparency(engine) {
  engine.updateTint();
  engine.updateRings();
  engine.queueRebuild();
}
if (REDUCE_TRANSPARENCY) {
  REDUCE_TRANSPARENCY.addEventListener("change", () => {
    for (const e of engines.values()) { try { redrawTransparency(e); } catch { /* this one is already gone */ } }
  });
}

/**
 * Slimming the displacement map: crop the blank margin around it and replace it with a solid colour in the filter. The refraction drawn is identical, and every frame is much cheaper.
 *
 * The engine's map = a block the size of the element + a margin all around (about 2.5 × the blur radius: from 32 px for the loupe to 104 px for the panels),
 * filled entirely with neutral "no displacement" colour.
 * The margin is required: the filter covers an area one margin larger than the element (the blur samples pixels outside), and that ring needs displacement values too, or it would be read as "shift half the range up and left".
 * The problem is how Chromium uses the map: for SVG filters referenced in backdrop-filter, its bitmap is sent whole to the GPU process with every frame's compositing data
 * (not through the texture cache). As long as anything on the page moves (the flowing wave, the three bouncing bars in the list), every frame moves the maps of all visible glass:
 * a 58×58 round button has a 138×138 map (80% margin); the 342×68 top bar has a 438×164 one.
 * Measured on a 120 Hz screen while playing: the compositor thread used 17% of a core, versus 2% with a plain blur without maps; the whole difference is moving maps.
 *
 * Method: after the engine builds the filter, crop the middle of the map (exactly the element's size) into its own image, and change the filter to
 *   feFlood (neutral colour, filling the filter region) + feImage (the cropped map, covering only the element) → feMerge → the rest unchanged.
 * The resulting "displacement image" is identical pixel for pixel, with two thirds less data sent (80% less for round buttons). Measured, the compositor thread went from 17% to 4.5%.
 * The engine's files are not modified; only two methods on this engine instance are wrapped (like evenLight). Cropping is asynchronous (a few tens of ms), so the original map is used until it is ready.
 */
const slimCache = new Map();        // original map URL → { refs, promise → { url, neutral } | null }
function slimAcquire(map) {
  let e = slimCache.get(map.url);
  if (!e) {
    e = { refs: 0, out: null, promise: null };
    e.promise = (async () => {
      try {
        const blob = await (await fetch(map.url)).blob();
        const bmp = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
        const c = document.createElement("canvas");
        c.width = map.mapWidth; c.height = map.mapHeight;
        c.getContext("2d").drawImage(bmp, -map.padX, -map.padY);
        // the neutral colour of the margin: read the top-left pixel (the engine writes 128, 128, 0; what is read is what counts, in case the engine changes it later)
        const one = document.createElement("canvas"); one.width = one.height = 1;
        const g1 = one.getContext("2d", { willReadFrequently: true }); g1.drawImage(bmp, 0, 0);
        const px = g1.getImageData(0, 0, 1, 1).data;
        if (bmp.close) bmp.close();
        if (px[3] !== 255) return null;                                  // the margin is not an opaque solid colour: not a map we recognise, leave it alone
        const cut = await new Promise((resolve) => c.toBlob(resolve, "image/png"));
        return cut ? (e.out = { url: URL.createObjectURL(cut), neutral: `rgb(${px[0]},${px[1]},${px[2]})` }) : null;
      } catch { return null; }                                           // cannot crop (very old browsers): use the original
    })();
    slimCache.set(map.url, e);
  }
  e.refs++;
  return e;
}
function slimRelease(key) {
  const e = key && slimCache.get(key);
  if (!e || --e.refs > 0) return;
  slimCache.delete(key);
  e.promise.then((out) => { if (out) URL.revokeObjectURL(out.url); });
}
function slimLens(engine) {
  if (typeof engine.buildFilterDOM !== "function" || typeof engine.teardownFilter !== "function" || typeof createImageBitmap !== "function") return;
  const build = engine.buildFilterDOM.bind(engine), teardown = engine.teardownFilter.bind(engine);
  engine.teardownFilter = function () { slimRelease(this.__slim); this.__slim = null; teardown(); };
  engine.buildFilterDOM = function (w, h, map) {
    build(w, h, map);
    const svg = this.svgEl, img = svg && svg.querySelector("feImage");
    const prev = this.__slim; this.__slim = null;
    if (!img || !map || !map.url || !(map.padX > 0 || map.padY > 0) || !(map.mapWidth > 0 && map.mapHeight > 0)) { slimRelease(prev); return; }
    const entry = slimAcquire(map);
    this.__slim = map.url;
    slimRelease(prev);                                                   // take the new one before releasing the old: the same map is never released and cropped again
    entry.promise.then((out) => {
      if (!out || this.svgEl !== svg || !img.isConnected) return;        // the filter was rebuilt while cropping (the size changed)
      const NS = "http://www.w3.org/2000/svg", name = img.getAttribute("result") || "encoded";
      const flood = document.createElementNS(NS, "feFlood"), merge = document.createElementNS(NS, "feMerge");
      flood.setAttribute("flood-color", out.neutral); flood.setAttribute("result", "qlNeutral");
      for (const from of ["qlNeutral", "qlCut"]) { const node = document.createElementNS(NS, "feMergeNode"); node.setAttribute("in", from); merge.appendChild(node); }
      merge.setAttribute("result", name);
      for (const [k, v] of [["href", out.url], ["x", 0], ["y", 0], ["width", w], ["height", h], ["result", "qlCut"]]) img.setAttribute(k, v);
      img.before(flood); img.after(merge);
    });
  };
}

// screen size / orientation changed: radii may have changed (CSS variables are set per breakpoint), reread
let timer = 0;
function syncRadii() {
  for (const [el, engine] of engines) {
    const r = radiusOf(el);
    if (r !== engine.getConfig().borderRadius) engine.updateConfig({ borderRadius: r });
  }
}
if (typeof window !== "undefined") window.addEventListener("resize", () => { clearTimeout(timer); timer = setTimeout(syncRadii, 120); });

/** debug: number of engines, how many maps are shared, how long generating maps took */
export const glassMetrics = () => (globalThis.__QUICK_LIQUID__ ? globalThis.__QUICK_LIQUID__.metrics() : null);
/** whether this browser has full refraction (false = the CSS fallback) */
export const glassRefracts = () => !IS_WEBKIT && LiquidGlassEngine._svgOk === true;
