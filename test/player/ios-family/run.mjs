// run.mjs — the iOS family check: installs a test build of the app on each simulator in turn and lets tour.js walk through every screen
// (first launch, then Chinese light / dark, English light, rotated and back), saving a screenshot of each screen with the screen's real outline
// and the layout problems tour.js found (report.json). Not part of npm test; run it alone (it keeps a simulator and the CPU busy).
//
//   node test/player/ios-family/run.mjs <output folder> build                 make the test build (app/www patched with the tour, Debug, simulator)
//   node test/player/ios-family/run.mjs <output folder> <udid> [<udid>…]      run the tour on these simulators, one after another
//
// Rotation cannot be done from the command line: when a device reaches that step this prints "ROTATE <udid>" (and "ROTATE-BACK <udid>"), and the tour waits
// up to two minutes for the screen to turn (rotate it in Simulator, or with the simulator tool); ROTATE=0 skips the rotated screens; DISPLAY_ID picks the screen on devices with two (iPhone Duo: 1 = outer); ONLY=rotate runs just the rotated pass (songs loaded, upright main screen, turned, back). Muted, synthetic songs, no real separation model.
// Afterwards rebuild the normal app (app/: npm run ios), since this leaves the tour in app/www and app/ios/App/App/public.
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import http from "node:http";
import { execFileSync, spawnSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../../..");
const [OUT, ...rest] = process.argv.slice(2);
if (!OUT || !rest.length) { console.error("usage: run.mjs <output folder> build | <udid>…"); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });
const DERIVED = path.join(OUT, ".build");
const APP = path.join(DERIVED, "Build/Products/Debug-iphonesimulator/App.app");
const BUNDLE = "studio.stretch.prostretch";
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", ...opts });

if (rest[0] === "build") {
  const www = path.join(ROOT, "app/www");
  sh(process.execPath, [path.join(ROOT, "app/scripts/build-web.mjs"), "--models=none"], { cwd: path.join(ROOT, "app") });
  for (const rel of ["test/player/e2e/in-page.js", "test/player/layout-audit.js", "test/player/ios-family/tour.js"]) { fs.mkdirSync(path.dirname(path.join(www, rel)), { recursive: true }); fs.copyFileSync(path.join(ROOT, rel), path.join(www, rel)); }
  const index = path.join(www, "player/index.html"), html = fs.readFileSync(index, "utf8");
  fs.writeFileSync(index, html.replace("</body>", '<script type="module" src="../test/player/ios-family/tour.js"></script>\n</body>'));
  sh("npx", ["cap", "copy", "ios"], { cwd: path.join(ROOT, "app") });
  const r = spawnSync("xcodebuild", ["-project", path.join(ROOT, "app/ios/App/App.xcodeproj"), "-scheme", "App", "-configuration", "Debug", "-sdk", "iphonesimulator",
    "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", DERIVED, "CODE_SIGNING_ALLOWED=NO", "build"], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) { console.error(r.stdout.split("\n").filter((l) => /error:/.test(l)).slice(0, 20).join("\n")); process.exit(1); }
  console.log("built", APP);
  process.exit(0);
}

const report = fs.existsSync(path.join(OUT, "report.json")) ? JSON.parse(fs.readFileSync(path.join(OUT, "report.json"), "utf8")) : {};
const save = () => fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 1));
let current = null;     // { udid, name, dir, n, done }

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const reply = (obj) => { res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" }); res.end(JSON.stringify(obj)); };
    if (req.method === "OPTIONS") return reply({});
    const msg = body ? JSON.parse(body) : {}, c = current;
    if (!c) return reply({ stop: true });
    const entry = report[c.name];
    switch (req.url) {
      case "/hello": entry.phases.push(`${process.env.ONLY || msg.phase} ${msg.w}×${msg.h}`); console.log(`  ${c.name}: phase ${process.env.ONLY || msg.phase} (${msg.w}×${msg.h})`); return reply(process.env.ONLY ? { phase: process.env.ONLY } : {});
      case "/shot": {
        const file = `${String(c.n++).padStart(2, "0")}-${msg.state.replace(/[^\w·-]+/g, "_")}.png`;
        spawnSync("xcrun", ["simctl", "io", c.udid, "screenshot", "--mask", "black", ...(process.env.DISPLAY_ID ? [`--display=${process.env.DISPLAY_ID}`] : []), path.join(c.dir, file)], { stdio: "ignore" });
        entry.screens.push({ state: msg.state, file, size: `${msg.w}×${msg.h}`, safe: msg.safe.join(" "), screenR: msg.screenR, issues: msg.issues, errors: msg.errors });
        if (msg.issues.length || msg.errors.length) console.log(`    ${msg.state}: ${msg.issues.length} issues${msg.errors.length ? `, ${msg.errors.length} script errors` : ""}`);
        save(); return reply({});
      }
      case "/appearance": spawnSync("xcrun", ["simctl", "ui", c.udid, "appearance", msg.mode]); return reply({});
      case "/rotate": if (process.env.ROTATE === "0") return reply({ skip: true }); console.log(`${msg.back ? "ROTATE-BACK" : "ROTATE"} ${c.udid}`); return reply({});
      case "/done": c.done("done"); return reply({});
      case "/fail": entry.failure = msg.error; console.log(`  ${c.name}: tour failed: ${String(msg.error).split("\n")[0]}`); save(); c.done("failed"); return reply({});
      default: return reply({});
    }
  });
});
await new Promise((r) => server.listen(8765, "127.0.0.1", r));

for (const udid of rest) {
  const info = JSON.parse(sh("xcrun", ["simctl", "list", "devices", "-j"])).devices, runtime = Object.keys(info).find((k) => info[k].some((d) => d.udid === udid)), dev = runtime && info[runtime].find((d) => d.udid === udid);
  if (!dev) { console.log(`no simulator ${udid}`); continue; }
  // the report entry and the folder carry the system version and the start of the udid: two simulators may share a device name
  const name = `${dev.name} (${runtime.split(".").pop().replace(/-/g, ".").replace(/^([A-Za-z]+)\./, "$1 ")}, ${udid.slice(0, 8)})`, dir = path.join(OUT, name.replace(/[^\w.-]+/g, "_").replace(/_+$/, ""));
  fs.mkdirSync(dir, { recursive: true });
  report[name] = { udid, phases: [], screens: [] }; save();
  console.log(`${name} (${udid})`);
  spawnSync("xcrun", ["simctl", "boot", udid], { stdio: "ignore" });
  spawnSync("xcrun", ["simctl", "bootstatus", udid, "-b"], { stdio: "ignore" });
  spawnSync("xcrun", ["simctl", "ui", udid, "appearance", "light"]);
  spawnSync("xcrun", ["simctl", "uninstall", udid, BUNDLE], { stdio: "ignore" });
  sh("xcrun", ["simctl", "install", udid, APP]);
  let timer = null;
  const result = await new Promise((resolve) => {
    current = { udid, name, dir, n: 0, done: resolve };
    sh("xcrun", ["simctl", "launch", udid, BUNDLE]);
    timer = setTimeout(() => resolve("timed out"), 15 * 60 * 1000);
  });
  clearTimeout(timer);
  current = null;
  report[name].result = result; save();
  console.log(`  ${name}: ${result}, ${report[name].screens.length} screens, ${report[name].screens.reduce((a, s) => a + s.issues.length, 0)} issues`);
  spawnSync("xcrun", ["simctl", "terminate", udid, BUNDLE], { stdio: "ignore" });
  spawnSync("xcrun", ["simctl", "shutdown", udid], { stdio: "ignore" });
}
server.close();
