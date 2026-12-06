// render-logo.mjs — the background layer of the app icon (ProStretch.icon, Icon Composer's format): the main screen's actual wave shader
// (GlowWave in player/widgets/glow.js, adapted from aaaa-zhen's glsl-playground; see its header) draws the wave enlarged, and a square is cropped from it.
// The square's left edge = the wave's left end (the stage's left edge), its right edge = the middle of the wave; so it shows the wave's left half: entering thin from the left, dipping (the "body"),
// rising to the upper right, where several light bands cross into a knot. One dark and one light version (light uses the app's light-appearance teal palette). Needs headless Chrome (the same one the end-to-end tests use).
//
// The icon has two layers (Apple's requirement for Liquid Glass icons: a background layer + a foreground layer, with the glass effect drawn by the system):
//   background = the two PNGs drawn here (ProStretch.icon/Assets/aurora-dark.png, aurora-light.png; the dark appearance uses the dark one)
//   foreground = ProStretch.icon/Assets/note.svg: a flat, solid white note. Highlights, refraction, edge dispersion and shadow are all added live by the system,
//          so none of that is drawn into the foreground (in Apple's words: do not paint specular highlights, drop shadows, blurs or glows into the layers)
//   Exception: in the light appearance the white note sits on a light background, and the system's shadow is too narrow (Icon Composer only lets you choose the shadow type and strength, not its size),
//          so the note is occasionally hard to see on small icons. Hence note-halo.png on top of the background layer: a heavily blurred dark blue-grey ring in the note's shape, shifted down a little,
//          hollowed out in the note's shape (otherwise it would show through the translucent glass note and grey it out). Only shown in the light appearance; its strength is set in icon.json
//
// The background is built in layers (all measured from the square's side, so it scales without distortion):
//   a diagonal base gradient → a few large, very soft colour blobs (like a mesh gradient, with colours from the wave and the app's background) → the wave's own ambient light (the same wave blurred and faded,
//   as if lighting the background) → a diagonal highlight in the top-left corner → darkened edges (vignette) → fine grain (otherwise large gradients band and look plasticky) → the wave on top.
//   Glow, ambient light and vignette are all kept light: the wave should be clean, with the background only supporting it.
//
//   node app/resources/render-logo.mjs     → the two backgrounds, then the whole icon rendered as the system would with Icon Composer's ictool:
//                                            app/resources/logo-preview-{default,dark,tinted-light,tinted-dark,clear-light,clear-dark}.png
//                                            then the Android icons (see android() below)
//   node app/resources/render-logo.mjs <out.png> '<json>'   draw a single background with other parameters (see LOGO below; shots: [...] + cols draws a comparison sheet)
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { start } from "../../test/player/e2e/harness.mjs";
const HERE = path.dirname(url.fileURLToPath(import.meta.url));
// The chosen frame. halfW = the stage's half-width (pixels, = the square's side); unit = the stage's half-height (0.48 × half-width in the app, enlarged here for a taller, thicker wave);
// amp wave height, spread dispersion, glow brightness, ripple small ripples (typical values while playing); phase = where the wave has moved to; halo = how much the outer glow is reduced (0 = as in the app);
// vertical placement: mid = the height of the centre line within the square (0 top … 1 bottom); without mid it is placed by "visual centre of mass":
// measure the brightness centroid of the wave within the square and put it at optical (the visual centre is a little above the geometric one, standard practice in graphic design)
const LOGO = { halfW: 1024, unit: 600, amp: 0.5, spread: 1.05, glow: 0.026, ripple: 0.1, phase: 2.0, optical: 0.47, halo: 0.28, out: 1024 };
// the wide shadow under the note (note-halo.png): the note shape shifted down by dy, blurred by blur (standard deviation, pixels, at a 1024 side), colour color, with the note hollowed out
const HALO = { dy: 14, blur: 56, color: "rgb(34,40,90)" };
const jobs = process.argv[2] ? [[process.argv[2], { ...LOGO, ...JSON.parse(process.argv[3] || "{}") }]]
  : [[path.join(HERE, "ProStretch.icon/Assets/aurora-dark.png"), LOGO], [path.join(HERE, "ProStretch.icon/Assets/aurora-light.png"), { ...LOGO, light: true }]];
const env = await start();
try {
  for (const [out, P] of jobs) await render(out, P);
  if (!process.argv[2]) { await noteHalo(); await android(); }
} finally { await env.stop(); }
if (!process.argv[2]) preview();

/** the wide shadow under the note (see the top of the file and HALO) */
async function noteHalo() {
  const page = await env.newPage({ width: 800, height: 800 });
  await page.goto("/__logo_blank");
  const data = await page.eval(async ({ svg, H, side }) => {
    const note = new Image(); note.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg); await note.decode();
    const shape = document.createElement("canvas"); shape.width = shape.height = side;
    const sx = shape.getContext("2d"); sx.drawImage(note, 0, H.dy, side, side);
    sx.globalCompositeOperation = "source-in"; sx.fillStyle = H.color; sx.fillRect(0, 0, side, side);
    const c = document.createElement("canvas"); c.width = c.height = side;
    const x = c.getContext("2d"); x.filter = `blur(${H.blur}px)`; x.drawImage(shape, 0, 0); x.filter = "none";
    x.globalCompositeOperation = "destination-out"; x.drawImage(note, 0, 0, side, side);
    return c.toDataURL("image/png");
  }, { svg: fs.readFileSync(path.join(HERE, "ProStretch.icon/Assets/note.svg"), "utf8"), H: HALO, side: LOGO.out });
  const out = path.join(HERE, "ProStretch.icon/Assets/note-halo.png");
  fs.writeFileSync(out, Buffer.from(data.split(",")[1], "base64"));
  console.log("ok", out);
}

/**
 * Android icons: the same two layers, but Android adds no glass and has no light / dark sets, so the dark background is used (a white note on a light background without the glass shadow is hard to see).
 *   Adaptive icon (8.0+): background and foreground layers of 108dp each, of which the launcher shows only the middle 72dp (then masked to each vendor's shape), the outer ring reserved for parallax and scaling animations;
 *     so the background is drawn 1/4 larger on every side (pad), with the middle exactly like the iOS icon; foreground = the note placed in the middle at the same proportions.
 *     The monochrome layer ("themed icons", 13+) also uses this note; the system only looks at its shape.
 *   Legacy icons (7.x): finished images, one square with rounded corners and one round, 48dp.
 * Written to android/app/src/main/res/mipmap-{mdpi…xxxhdpi}/: the largest is drawn first, then scaled down to each density with sips
 */
async function android() {
  const res = path.join(HERE, "../android/app/src/main/res");
  if (!fs.existsSync(res)) { console.log("no Android project: skipping the Android icons"); return; }
  const pngs = await render(null, { ...LOGO, pad: 0.25, android: true, noteSvg: fs.readFileSync(path.join(HERE, "ProStretch.icon/Assets/note.svg"), "utf8") });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prostretch-icon-"));
  try {
    for (const [name, data] of Object.entries(pngs)) fs.writeFileSync(path.join(tmp, `${name}.png`), Buffer.from(data.split(",")[1], "base64"));
    for (const [dir, k] of [["mdpi", 1], ["hdpi", 1.5], ["xhdpi", 2], ["xxhdpi", 3], ["xxxhdpi", 4]]) {
      const size = (src, dp, out) => execFileSync("sips", ["-z", String(dp * k), String(dp * k), path.join(tmp, `${src}.png`), "--out", path.join(res, `mipmap-${dir}`, out)], { stdio: "ignore" });
      size("bg", 108, "ic_launcher_background.png");
      size("fg", 108, "ic_launcher_foreground.png");
      size("square", 48, "ic_launcher.png");
      size("round", 48, "ic_launcher_round.png");
    }
    console.log("ok", path.join(res, "mipmap-*/ic_launcher*.png"));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/** render the whole icon as the system would (six appearances) with ictool, which comes with Icon Composer. Skipped without Xcode */
function preview() {
  const ictool = "/Applications/Xcode.app/Contents/Applications/Icon Composer.app/Contents/Executables/ictool";
  if (!fs.existsSync(ictool)) { console.log("no Icon Composer: skipping the preview"); return; }
  for (const r of ["Default", "Dark", "TintedLight", "TintedDark", "ClearLight", "ClearDark"]) {
    const out = path.join(HERE, `logo-preview-${r.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase()}.png`);
    execFileSync(ictool, [path.join(HERE, "ProStretch.icon"), "--export-image", "--output-file", out, "--platform", "iOS", "--rendition", r, "--width", "1024", "--height", "1024", "--scale", "1"]);
    console.log("ok", out);
  }
}

/** draw the background. out = where to write (null = do not write, return a data URL; with P.android, return the images Android needs, see android()) */
async function render(out, P) {
  const page = await env.newPage({ width: 800, height: 800 });
  await page.goto("/__logo_blank");
  const data = await page.eval(async (P) => {
    document.documentElement.innerHTML = "<body style='margin:0'></body>";
    const { GlowWave } = await import("/player/widgets/glow.js");
    // pad: how much more to draw around the square (as a fraction of the side; for Android's adaptive icons). The wave and blobs are placed by the middle square, and the extra area is the gradients extending naturally
    const shots = P.shots || [P], side = P.out, cols = P.cols || 1, rows = Math.ceil(shots.length / cols);
    const pad = P.pad || 0, off = Math.round(pad * side), full = side + 2 * off;
    const sheet = document.createElement("canvas"), sg = sheet.getContext("2d");
    sheet.width = full * cols; sheet.height = full * rows;
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);       // the grain is the same every time
    const grain = document.createElement("canvas"); grain.width = grain.height = full;
    { const gx = grain.getContext("2d"), im = gx.createImageData(full, full);
      for (let i = 0; i < im.data.length; i += 4) { const v = 128 + (rnd() + rnd() + rnd() - 1.5) * 120; im.data[i] = im.data[i + 1] = im.data[i + 2] = v; im.data[i + 3] = 255; }
      gx.putImageData(im, 0, 0); }

    for (let k = 0; k < shots.length; k++) {
      const s = { ...P, ...shots[k] }, light = !!s.light;
      // 1. the wave: drawn with the app's shader on a canvas larger than the square (stage centred), then moved into the square
      const W = 2 * s.halfW, H = Math.ceil(2 * s.unit + 200);
      const c = document.createElement("canvas"); c.width = W; c.height = H; document.body.appendChild(c);
      const g = new GlowWave(c); if (!g.ok) throw new Error("no webgl");
      const gl = g.gl, u = g.u;
      gl.viewport(0, 0, W, H);
      gl.uniform2f(u.uRes, W, H); gl.uniform1f(u.uMidY, H / 2); gl.uniform1f(u.uUnit, s.unit); gl.uniform1f(u.uHalfW, s.halfW);
      gl.uniform1f(u.uPhase, s.phase); gl.uniform1f(u.uAmp, s.amp); gl.uniform1f(u.uSpread, s.spread); gl.uniform1f(u.uGlow, s.glow); gl.uniform1f(u.uRipple, s.ripple);
      gl.uniform1f(u.uLight, light ? 1 : 0);
      gl.uniform3f(u.uCore, ...g.core); g.pal.forEach((v, i) => gl.uniform3f(u["uPal" + i], ...v)); g.dpal.forEach((v, i) => gl.uniform3f(u["uDark" + i], ...v));
      gl.disable(gl.SCISSOR_TEST); gl.clear(gl.COLOR_BUFFER_BIT); gl.drawArrays(gl.TRIANGLES, 0, 3);
      const z = side / s.halfW;                                    // square side = stage half-width
      // Reduce the outer glow a little: the very faint ring (alpha around halo) is faded out, while the bright core and colour bands stay as they are. halo = 0 is exactly as in the app.
      // alpha is changed with an SVG filter (computed in floating point on the GPU); reading back 8 bits and dividing by alpha would break faint areas into grain
      const t = s.halo || 0, keep = (x) => { if (!t) return x; const e = Math.min(1, Math.max(0, (x - 0.4 * t) / (1.2 * t))); return x * e * e * (3 - 2 * e); };
      document.getElementById("trimSvg")?.remove();
      document.body.insertAdjacentHTML("beforeend", `<svg id="trimSvg" width="0" height="0" style="position:absolute"><filter id="trim" color-interpolation-filters="sRGB"><feComponentTransfer>
        <feFuncA type="table" tableValues="${Array.from({ length: 65 }, (_, i) => keep(i / 64).toFixed(4)).join(" ")}"/></feComponentTransfer></filter></svg>`);
      const wave = document.createElement("canvas"); wave.width = W; wave.height = H;
      { const wctx = wave.getContext("2d");
        if (t) {
          // the thin line at the left end is faint anyway, and reducing the glow everywhere would remove it too: restore a stretch on the left from the unreduced version (fading out towards the right)
          const tip = document.createElement("canvas"); tip.width = W; tip.height = H;
          const tc = tip.getContext("2d"), m = tc.createLinearGradient(0, 0, 0.45 * s.halfW, 0);
          tc.drawImage(c, 0, 0); tc.globalCompositeOperation = "destination-in";
          m.addColorStop(0, "#000"); m.addColorStop(1, "rgba(0,0,0,0)"); tc.fillStyle = m; tc.fillRect(0, 0, W, H);
          wctx.drawImage(tip, 0, 0);
          wctx.filter = "url(#trim)";
        }
        wctx.drawImage(c, 0, 0); }
      let wy;                                                      // the stage's left edge on the square's left edge; vertical placement: see the note on LOGO
      if (typeof s.mid === "number") wy = s.mid * side - (H / 2) * z;
      else {
        const buf = new Uint8Array(W * H * 4); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        let sw = 0, sy = 0;
        for (let y = 0; y < H; y += 2) for (let x = 0; x < s.halfW; x += 2) { const a = buf[(y * W + x) * 4 + 3]; sw += a; sy += a * (H - 1 - y); }   // measure only the half within the square; readPixels goes bottom to top
        wy = s.optical * side - (sy / sw) * z;
      }
      const wx = 0;
      const ox = (k % cols) * full, oy = Math.floor(k / cols) * full, px = (f) => f * side;   // px: fraction of the side → pixels
      const fill = () => sg.fillRect(-off, -off, full, full);

      sg.save(); sg.beginPath(); sg.rect(ox, oy, full, full); sg.clip(); sg.translate(ox + off, oy + off);
      // 2. base colour: diagonal gradient
      const base = sg.createLinearGradient(0, 0, side, side);
      (light ? [[0, "#fbfaff"], [0.5, "#ecebfa"], [1, "#dcdef2"]] : [[0, "#1d1a42"], [0.45, "#0f0d26"], [1, "#04040b"]]).forEach(([o, col]) => base.addColorStop(o, col));
      sg.fillStyle = base; fill();
      // 3. soft blobs: [x, y, radius, colour] (fractions)
      const blobs = light
        ? [[0.12, 0.08, 0.7, "rgba(255,255,255,.95)"], [0.92, 0.18, 0.6, "rgba(214,208,255,.65)"], [0.88, 0.92, 0.75, "rgba(178,232,250,.5)"], [0.1, 0.95, 0.6, "rgba(208,214,250,.55)"]]
        : [[0.1, 0.05, 0.75, "rgba(86,70,190,.3)"], [0.95, 0.15, 0.55, "rgba(140,40,90,.22)"], [0.95, 0.98, 0.8, "rgba(10,70,190,.3)"], [0.0, 1.0, 0.6, "rgba(0,0,0,.28)"]];
      for (const [x, y, r, col] of blobs) {
        const gr = sg.createRadialGradient(px(x), px(y), 0, px(x), px(y), px(r));
        gr.addColorStop(0, col); gr.addColorStop(1, col.replace(/[\d.]+\)$/, "0)"));
        sg.fillStyle = gr; fill();
      }
      // 4. the wave's ambient light: the same wave heavily blurred and faded, laid underneath (in dark mode it "adds light", in light mode it is a faint teal layer)
      for (const [blur, alpha] of light ? [[0.09, 0.07], [0.035, 0.04]] : [[0.12, 0.08], [0.04, 0.04]]) {
        sg.save(); sg.filter = `blur(${px(blur)}px) saturate(1.3)`; sg.globalAlpha = alpha; sg.globalCompositeOperation = light ? "source-over" : "lighter";
        sg.drawImage(wave, wx, wy, W * z, H * z); sg.restore();
      }
      // 5. a diagonal streak of highlight in the top-left corner
      const sheen = sg.createLinearGradient(0, 0, px(0.6), px(0.6));
      sheen.addColorStop(0, light ? "rgba(255,255,255,.55)" : "rgba(255,255,255,.07)"); sheen.addColorStop(1, "rgba(255,255,255,0)");
      sg.fillStyle = sheen; fill();
      // 6. vignette
      const vig = sg.createRadialGradient(px(0.46), px(0.44), px(0.3), px(0.5), px(0.5), px(0.82));
      vig.addColorStop(0, "rgba(0,0,0,0)"); vig.addColorStop(1, light ? "rgba(60,60,130,.05)" : "rgba(0,0,0,.25)");
      sg.fillStyle = vig; fill();
      // 7. fine grain: only on the background (on top of the wave it would put sand-like specks in the light bands)
      sg.save(); sg.globalCompositeOperation = "overlay"; sg.globalAlpha = light ? 0.035 : 0.05;
      sg.drawImage(grain, -off, -off); sg.restore();
      // 8. the wave itself
      sg.drawImage(wave, wx, wy, W * z, H * z);
      sg.restore();
      c.remove();
    }
    if (!P.android) return sheet.toDataURL("image/png");
    // Android: the foreground (the note placed in the middle square, the same size as iOS), and the legacy square and round icons (the middle of the background + the note, cut to a rounded square / circle)
    const note = new Image(); note.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(P.noteSvg); await note.decode();
    const canvas = (w) => { const c = document.createElement("canvas"); c.width = c.height = w; return [c, c.getContext("2d")]; };
    const [fg, fx] = canvas(full); fx.drawImage(note, off, off, side, side);
    const legacy = (round) => {
      const [c, x] = canvas(side), m = side * 0.04, w = side - 2 * m, r = w * 0.2;      // leave a little margin, so it matches the size of other legacy icons
      x.beginPath(); if (round) x.arc(side / 2, side / 2, w / 2, 0, Math.PI * 2); else x.roundRect(m, m, w, w, r);
      x.clip(); x.drawImage(sheet, off, off, side, side, m, m, w, w); x.drawImage(note, m, m, w, w);
      return c.toDataURL("image/png");
    };
    return { bg: sheet.toDataURL("image/png"), fg: fg.toDataURL("image/png"), square: legacy(false), round: legacy(true) };
  }, P);
  if (!out) return data;
  fs.writeFileSync(out, Buffer.from(data.split(",")[1], "base64"));
  console.log("ok", out);
}
