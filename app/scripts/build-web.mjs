// build-web.mjs — copies ../player and the files it uses into www/ (the folder Capacitor packs into the app).
//
// Starting from player/index.html, it follows references: src / href in HTML, import / import() / new URL("…", import.meta.url) in JS,
// url(…) in CSS. A trailing ?v=… is stripped before looking for the file. Only files found are copied, with the folder layout unchanged (www/player, www/audio, www/engine, www/analysis),
// so the relative paths in player (../audio/…, ../engine/…) work as they are.
//
//   node scripts/build-web.mjs           release build
//   node scripts/build-web.mjs --models=ios | android | all | none   which copies of the model in ../models go into the package (default: all)
//   node scripts/build-web.mjs --debug   test build: starts muted, with debug info on screen (player/index.html?debug=1&mute=1)
//   node scripts/build-web.mjs --site    for a web site: the address of the site itself shows the player, and player/index.html sends the browser there (the address stays short)
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import crypto from "node:crypto";

const HERE = path.dirname(url.fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "../..");            // project root
const OUT = path.resolve(HERE, "../www");
const DEBUG = process.argv.includes("--debug"), SITE = process.argv.includes("--site");
// The app ships with the model in ../models (SCNet-Tran), installed by the page at first start (StemsUi.installBundled). --models picks the copies to pack:
// ios = the Core ML package, android = the .onnx, all = both (the default), none = no model. The model files are not in the repository (models/README.md says how to make them):
// when one the package needs is absent, the package is built without a model and says so.
const MODELS = ((a) => (a === undefined ? "all" : a.replace(/^--models=?/, "") || "all"))(process.argv.find((a) => a.startsWith("--models")));
if (!["ios", "android", "all", "none"].includes(MODELS)) throw new Error(`--models=${MODELS}: expected ios, android, all or none`);
{ const unknown = process.argv.slice(2).filter((a) => a !== "--debug" && a !== "--site" && !/^--models(=(ios|android|all|none)?)?$/.test(a)); if (unknown.length) throw new Error(`unknown argument ${unknown[0]}: expected --debug, --site or --models=ios|android|all|none`); }
const MODEL_DIR = path.join(SRC, "models");
const MODEL_FILES = (() => {
  if (MODELS === "none") return null;
  let catalog;
  try { catalog = JSON.parse(fs.readFileSync(path.join(MODEL_DIR, "models.json"), "utf8")); } catch { console.log("models/models.json not found or unreadable: building without a model"); return null; }
  const bundled = (u) => typeof u === "string" && !/^[a-z]+:/i.test(u), files = ["models.json"], checks = [];      // only files addressed relative to models.json are packed
  for (const m of catalog.models || []) {
    if (MODELS !== "ios" && bundled(m.url)) { files.push(m.url); checks.push({ rel: m.url, size: m.size, sha256: m.sha256 }); }
    if (MODELS !== "android") for (const part of m.coreml?.files || []) if (bundled(part.url)) { files.push(part.url); checks.push({ rel: part.url, size: part.size, sha256: part.sha256 }); }
  }
  const lost = files.filter((rel) => !fs.existsSync(path.join(MODEL_DIR, rel)));
  if (lost.length) { console.log(`models/: ${lost.length} model file(s) not found (${lost[0]}${lost.length > 1 ? ", …" : ""}): building without a model, see models/README.md`); return null; }
  // the app checks size and sha256 before it installs a model: a file that differs from models.json would ship but never install
  for (const c of checks) {
    const file = path.join(MODEL_DIR, c.rel);
    if ((c.size && fs.statSync(file).size !== c.size) || (c.sha256 && crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== String(c.sha256).toLowerCase())) throw new Error(`models/${c.rel}: size or sha256 differs from models.json, the app would refuse to install it (see models/README.md)`);
  }
  return files;
})();

const seen = new Set(), missing = [];
// entry points: the page, plus the stem-separation worker (it is opened with new Worker(new URL(...)), which the import / src search below cannot find)
const queue = ["player/index.html", "player/stems/separate-worker.js"];
const local = (ref) => ref && !/^(?:[a-z]+:|\/\/|#|data:|blob:)/i.test(ref);
const clean = (ref) => ref.split(/[?#]/)[0];

function refsOf(rel, text) {
  const ext = path.extname(rel), out = [];
  const add = (r) => { if (local(r) && clean(r) && !clean(r).endsWith("/")) out.push(clean(r)); };      // paths ending in / are folders (the runtime's path), not files
  if (ext === ".html") for (const m of text.matchAll(/\b(?:src|href)\s*=\s*"([^"]+)"/g)) add(m[1]);
  if (ext === ".css") for (const m of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) add(m[1]);
  if (ext === ".js" || ext === ".mjs") {
    const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");   // examples in comments do not count
    for (const m of code.matchAll(/\bimport\s+(?:[^"'`;]*?\sfrom\s+)?["']([^"']+)["']/g)) add(m[1]);
    for (const m of code.matchAll(/\bimport\(\s*["'`]([^"'`$]+)/g)) add(m[1]);
    for (const m of code.matchAll(/new URL\(\s*["'`]([^"'`$]+)/g)) add(m[1]);
    for (const m of code.matchAll(/\bfrom\s+["']([^"']+)["']/g)) add(m[1]);
  }
  return out;
}

fs.rmSync(OUT, { recursive: true, force: true });
while (queue.length) {
  const rel = queue.shift();
  if (seen.has(rel)) continue;
  seen.add(rel);
  const abs = path.join(SRC, rel);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { missing.push(rel); continue; }
  fs.mkdirSync(path.dirname(path.join(OUT, rel)), { recursive: true });
  fs.copyFileSync(abs, path.join(OUT, rel));
  if (/\.(html|css|js|mjs)$/.test(rel) && !rel.startsWith("player/vendor/ort/")) {      // the runtime is minified third-party code: do not search it for references (its strings would be taken for file names)
    for (const r of refsOf(rel, fs.readFileSync(abs, "utf8"))) {
      const next = path.posix.normalize(path.posix.join(path.posix.dirname(rel), r));
      if (!next.startsWith("..")) queue.push(next);
    }
  }
}
// ship third-party licences along with it
// ONNX Runtime Web (the stem-separation runtime): its scripts are imported at run time and its .wasm is fetched by the scripts, so both must be shipped explicitly
// (the licences page fetches the two long texts, Apache 2.0 and ONNX Runtime's third-party notices, when their sections open)
for (const extra of ["player/vendor/quick-liquid/LICENSE", "player/vendor/ort/LICENSE", "player/vendor/ort/ThirdPartyNotices.txt", "player/licenses/Apache-2.0.txt", "player/vendor/ort/ort.webgpu.min.mjs", "player/vendor/ort/ort-wasm-simd-threaded.asyncify.mjs", "player/vendor/ort/ort-wasm-simd-threaded.asyncify.wasm"]) {
  if (fs.existsSync(path.join(SRC, extra))) { fs.mkdirSync(path.dirname(path.join(OUT, extra)), { recursive: true }); fs.copyFileSync(path.join(SRC, extra), path.join(OUT, extra)); seen.add(extra); }
}
// the sample songs (picker.js reads samples/index.json and the files it lists, so the search above cannot find them): the whole folder
{
  const dir = path.join(SRC, "player/samples");
  for (const name of fs.readdirSync(dir).filter((n) => !n.endsWith(".md"))) {
    const rel = `player/samples/${name}`;
    fs.mkdirSync(path.join(OUT, "player/samples"), { recursive: true }); fs.copyFileSync(path.join(SRC, rel), path.join(OUT, rel)); seen.add(rel);
  }
}
// Write the build time into the page ("Build year-month-day hour:minute" at the bottom of settings); the URLs of app.js and the style sheets carry it,
// so even if the WebView cached the previous build's scripts, the changed URLs force fresh ones
{
  const d = new Date(), z = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`, v = stamp.replace(/\D/g, "");
  // the version numbers match the Xcode project's (MARKETING_VERSION and CURRENT_PROJECT_VERSION), or APP_VERSION and APP_BUILD in the environment when a build sets them; omitted if they cannot be read
  let appVersion = "";
  if (process.env.APP_VERSION) appVersion = `${process.env.APP_VERSION}${process.env.APP_BUILD ? ` (${process.env.APP_BUILD})` : ""}`;
  else try { const pbx = fs.readFileSync(path.resolve(HERE, "../ios/App/App.xcodeproj/project.pbxproj"), "utf8"), mv = /MARKETING_VERSION = ([^;]+);/.exec(pbx), bv = /CURRENT_PROJECT_VERSION = ([^;]+);/.exec(pbx); if (mv) appVersion = `${mv[1].trim()}${bv ? ` (${bv[1].trim()})` : ""}`; } catch { /* no iOS project */ }
  const f = path.join(OUT, "player/index.html");
  let html = fs.readFileSync(f, "utf8");
  html = html.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n<meta name="app-build" content="${stamp}">\n<meta name="app-version" content="${appVersion}">`)
    .replace('<script type="module" src="app.js"></script>', `<script type="module" src="app.js?v=${v}"></script>`)
    .replace('<link rel="stylesheet" href="player.css">', `<link rel="stylesheet" href="player.css?v=${v}">`);
  if (MODEL_FILES) html = html.replace('<meta charset="utf-8">', '<meta charset="utf-8">\n<meta name="app-models" content="../models/models.json">');
  if (!html.includes("app-build") || !html.includes(`app.js?v=${v}`)) throw new Error("build stamp: player/index.html has changed shape, the stamp was not inserted");
  fs.writeFileSync(f, html);
  // the style sheet is split into several files (player.css only @imports them in order): their URLs carry the build time too
  const cssFile = path.join(OUT, "player/player.css"), css = fs.readFileSync(cssFile, "utf8"), stamped = css.replace(/@import url\("(styles\/[\w-]+\.css)"\)/g, `@import url("$1?v=${v}")`);
  if (stamped === css) throw new Error("build stamp: no @import found in player/player.css, it has changed shape");
  fs.writeFileSync(cssFile, stamped);
}
// entry on a web site (--site): the player's own page at the top, with <base> pointing into player/ so every relative address in it still resolves there
if (SITE) {
  const html = fs.readFileSync(path.join(OUT, "player/index.html"), "utf8"), based = html.replace('<meta charset="utf-8">', '<meta charset="utf-8">\n<base href="player/">');
  if (based === html) throw new Error("site entry: player/index.html has changed shape, <base> was not inserted");
  fs.writeFileSync(path.join(OUT, "index.html"), based);
  // the page's old place sends the browser to the top (keeping what follows ? and #), so the address never shows player/index.html
  fs.writeFileSync(path.join(OUT, "player/index.html"), '<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>ProStretch</title><script>location.replace("../" + location.search + location.hash)</script><a href="../">ProStretch</a>\n');
}
// entry in the app: it opens www/index.html, which redirects to player/
// the full index.html is written out: Capacitor's file server treats an address without an extension (player/) as a page route and would serve the root index.html again, looping forever
const target = DEBUG ? "player/index.html?debug=1&mute=1" : "player/index.html";
// background follows the system dark / light (like the native launch screen's background, which LaunchScreen.storyboard sets to systemGroupedBackground: light #f2f2f7, dark #000)
if (!SITE) fs.writeFileSync(path.join(OUT, "index.html"), `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark"><style>html{background:#000}@media (prefers-color-scheme: light){html{background:#f2f2f7}}</style><script>location.replace(${JSON.stringify(target)})</script>\n`);

// the model: models.json as it is, plus the copies chosen above (iOS runs the .mlpackage, Android the .onnx)
let modelBytes = 0;
if (MODEL_FILES) {
  for (const rel of MODEL_FILES) { const to = path.join(OUT, "models", rel); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(MODEL_DIR, rel), to); modelBytes += fs.statSync(to).size; }
  console.log(`www/models/: the bundled model (${MODELS}), ${(modelBytes / 1048576).toFixed(0)} MB`);
}
const bytes = [...seen].filter((r) => fs.existsSync(path.join(OUT, r))).reduce((s, r) => s + fs.statSync(path.join(OUT, r)).size, 0);
console.log(`www/: ${seen.size - missing.length} files, ${(bytes / 1024).toFixed(0)} KB${DEBUG ? " (test build: muted + debug info)" : ""}`);
if (missing.length) { console.log("not found:\n  " + missing.join("\n  ")); process.exitCode = 1; }
