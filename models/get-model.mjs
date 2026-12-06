// get-model.mjs — fetches SCNet-Tran from its authors' release and converts it into the files the apps pack:
// scnet-tran.onnx (Android, and importing into the web player) and, on macOS, scnet-tran.mlpackage (iOS). Start it with get-model.sh or get-model.bat.
//
//   node get-model.mjs [--yes] [--no-coreml] [--out=<folder>]
//     --yes         do not ask before starting
//     --no-coreml   make only the .onnx (Core ML conversion needs macOS and is skipped elsewhere anyway)
//     --out=<dir>   put the files and an updated copy of models.json there instead of in this folder
//
// What it does, all inside models/.work/ (about 1 GB on macOS, more on Linux; safe to delete afterwards):
//   1. checks out Music-Source-Separation-Training (the model code) at a fixed commit;
//   2. creates a Python environment with the pinned packages in tools/separate/requirements.txt;
//   3. downloads the checkpoint and its config from that project's release, and checks their size and SHA-256;
//   4. lists what the checkpoint would import without unpickling it (tools/separate/pklscan.py), and stops on anything unexpected;
//   5. exports the network with tools/separate/export_scnet.py and, on macOS, export_coreml.py;
//   6. writes the sizes and SHA-256 of the new files into models.json (the app and the build check them).
// Needs git, curl and Python 3.11 (set PYTHON to use another interpreter). Downloads go through curl, which follows the HTTPS_PROXY environment variable.
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import crypto from "node:crypto";
import readline from "node:readline/promises";
import { spawnSync } from "node:child_process";

const HERE = path.dirname(url.fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const WORK = path.join(HERE, ".work");
const TOOLS = path.join(ROOT, "tools", "separate");
const WIN = process.platform === "win32", MAC = process.platform === "darwin";

const MSST = { repo: "https://github.com/ZFTurbo/Music-Source-Separation-Training", commit: "1f700c386e0dd763fe0a57242bb9420dce987354" };
const RELEASE = `${MSST.repo}/releases/download/v1.0.14`;
const CKPT = { name: "model_scnet_tran_sdr_8.9272.ckpt", size: 41696502, sha256: "253882ba7222fd07bad164044b9b0d980a39bbb3e243be64d748244aff8fd4ef" };
const CONFIG = { name: "config_musdb18_scnet_tran.yaml", size: 4256, sha256: "d5f74af205d8b0f8d9daf9ac7f62bdba0d7b3c40ee108d7a54830090c7218fe5" };
const MODEL = { id: "scnet-tran", type: "scnet_tran", module: "models.scnet.scnet_tran", chunk: "132300", onnx: "scnet-tran.onnx", coreml: "scnet-tran.mlpackage" };

const args = process.argv.slice(2);
const unknown = args.filter((a) => !/^(--yes|--no-coreml|--out=.+)$/.test(a));
if (unknown.length) fail(`unknown argument ${unknown[0]}: expected --yes, --no-coreml or --out=<folder>`);
const OUT = path.resolve((args.find((a) => a.startsWith("--out=")) || "").slice(6) || HERE);
const COREML = MAC && !args.includes("--no-coreml");

function fail(text) { console.error(`\nget-model: ${text}`); process.exit(1); }
function step(text) { console.log(`\n== ${text}`); }
/** run a program, showing its output; stops the script when it fails */
function run(cmd, list, opts = {}) {
  const r = spawnSync(cmd, list, { stdio: "inherit", ...opts });
  if (r.error) fail(`could not start ${cmd}: ${r.error.message}`);
  if (r.status !== 0) fail(`${cmd} ${list[0] || ""} failed (exit status ${r.status})`);
}
/** run a program and return what it printed, or null when it cannot be run */
function ask(cmd, list, opts = {}) {
  const r = spawnSync(cmd, list, { encoding: "utf8", ...opts });
  return r.error || r.status !== 0 ? null : r.stdout.trim();
}
const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const matches = (file, want) => fs.existsSync(file) && fs.statSync(file).size === want.size && sha256(file) === want.sha256;

/** download one release file with curl (resuming a partial file), then check it; a file already there and correct is kept */
function fetchFile(want) {
  const file = path.join(WORK, want.name);
  if (matches(file, want)) { console.log(`${want.name}: already here`); return file; }
  run("curl", ["-fL", "--retry", "5", "-C", "-", "-o", file, `${RELEASE}/${want.name}`]);
  if (!matches(file, want)) { fs.rmSync(file, { force: true }); fail(`${want.name}: size or SHA-256 differs from the expected file, so it was deleted`); }
  return file;
}

/** a Python 3.11 to build the environment with: PYTHON if set (any version, your choice), else the first 3.11 found */
function findPython() {
  const version = (cmd, list) => ask(cmd, [...list, "-c", "import sys; print('%d.%d' % sys.version_info[:2])"]);
  if (process.env.PYTHON) { if (!version(process.env.PYTHON, [])) fail(`PYTHON=${process.env.PYTHON} cannot be run`); return [process.env.PYTHON, []]; }
  for (const [cmd, list] of [["python3.11", []], ["python3", []], ["python", []], ["py", ["-3.11"]]]) if (version(cmd, list) === "3.11") return [cmd, list];
  return fail("Python 3.11 was not found. Install it, or set PYTHON to the interpreter to use (other versions are untested).");
}

/** every file under dir, as paths relative to it with forward slashes, sorted */
function filesUnder(dir, rel = "") {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((e) => (e.isDirectory() ? filesUnder(dir, path.posix.join(rel, e.name)) : [path.posix.join(rel, e.name)]));
}

// ---------------------------------------------------------------- what is about to happen
console.log(`This downloads the SCNet-Tran checkpoint (${(CKPT.size / 1048576).toFixed(0)} MB) from
  ${RELEASE}/${CKPT.name}
and converts it on this computer into ${MODEL.onnx}${COREML ? ` and ${MODEL.coreml}` : ""} in
  ${OUT}
It also downloads the model code (${MSST.repo}, MIT) and Python packages from PyPI into
  ${WORK}  (1 GB or more)
The checkpoint is by Roman Solovyev (ZFTurbo); it was trained on MUSDB18-HQ, a dataset provided for educational,
non-commercial use. Whether and how you use or redistribute the resulting model is your own decision.`);
if (!args.includes("--yes")) {
  if (!process.stdin.isTTY) fail("not started from a terminal: pass --yes to go ahead without the question");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("\nGo ahead? [y/N] ")).trim().toLowerCase(); rl.close();
  if (answer !== "y" && answer !== "yes") { console.log("Nothing was downloaded."); process.exit(0); }
}
for (const tool of ["git", "curl"]) if (ask(tool, ["--version"]) === null) fail(`${tool} is needed and was not found`);
const [pyCmd, pyArgs] = findPython();
fs.mkdirSync(WORK, { recursive: true });

// ---------------------------------------------------------------- 1. the model code
step(`model code: ${MSST.repo} at ${MSST.commit.slice(0, 10)}`);
const msst = path.join(WORK, "msst");
if (ask("git", ["-C", msst, "rev-parse", "HEAD"]) === MSST.commit) console.log("already checked out");
else {
  fs.mkdirSync(msst, { recursive: true });
  if (!fs.existsSync(path.join(msst, ".git"))) { run("git", ["-C", msst, "init", "-q"]); run("git", ["-C", msst, "remote", "add", "origin", MSST.repo]); }
  run("git", ["-C", msst, "fetch", "-q", "--depth", "1", "origin", MSST.commit]);
  run("git", ["-C", msst, "-c", "advice.detachedHead=false", "checkout", "-q", "--detach", "FETCH_HEAD"]);
}

// ---------------------------------------------------------------- 2. the Python environment
step("Python environment (pinned packages)");
const env = path.join(WORK, "env"), py = WIN ? path.join(env, "Scripts", "python.exe") : path.join(env, "bin", "python");
const requirements = path.join(TOOLS, "requirements.txt"), stamp = path.join(env, ".requirements-sha256");
if (!fs.existsSync(py)) run(pyCmd, [...pyArgs, "-m", "venv", env]);
if (fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8") === sha256(requirements)) console.log("already installed");
else {
  run(py, ["-m", "pip", "install", "--disable-pip-version-check", "-r", requirements]);
  fs.writeFileSync(stamp, sha256(requirements));
}

// ---------------------------------------------------------------- 3. the checkpoint and its config
step("checkpoint and config");
const config = fetchFile(CONFIG), ckpt = fetchFile(CKPT);

// ---------------------------------------------------------------- 4. look inside the checkpoint before loading it
step("checkpoint contents (nothing is unpickled)");
run(py, ["-I", path.join(TOOLS, "pklscan.py"), ckpt]);

// ---------------------------------------------------------------- 5. convert
const made = path.join(WORK, "out");
fs.rmSync(made, { recursive: true, force: true }); fs.mkdirSync(made, { recursive: true });
const exportEnv = { ...process.env, MSST: msst, SCNET_MODULE: MODEL.module, CHUNK: MODEL.chunk };
step(`ONNX export → ${MODEL.onnx}`);
run(py, ["-W", "ignore", path.join(TOOLS, "export_scnet.py"), MODEL.type, config, ckpt, path.join(made, MODEL.onnx)], { env: exportEnv });
if (COREML) {
  step(`Core ML export → ${MODEL.coreml} (FP32)`);
  run(py, ["-W", "ignore", path.join(TOOLS, "export_coreml.py"), MODEL.type, config, ckpt, path.join(made, MODEL.coreml), "fp32"], { env: exportEnv });
} else console.log(`\nCore ML export skipped${MAC ? "" : " (it needs macOS)"}: the iOS app cannot be built with a model from this run.`);

// ---------------------------------------------------------------- 6. put the files in place and record their sizes and hashes
step(`files → ${OUT}`);
fs.mkdirSync(OUT, { recursive: true });
fs.copyFileSync(path.join(made, MODEL.onnx), path.join(OUT, MODEL.onnx));
if (COREML) {
  fs.rmSync(path.join(OUT, MODEL.coreml), { recursive: true, force: true });
  fs.cpSync(path.join(made, MODEL.coreml), path.join(OUT, MODEL.coreml), { recursive: true });
}
const catalogFile = path.join(OUT, "models.json"), before = fs.readFileSync(path.join(HERE, "models.json"), "utf8");
const catalog = JSON.parse(before), entry = catalog.models.find((m) => m.id === MODEL.id);
if (!entry) fail(`models.json has no model "${MODEL.id}"`);
const describe = (file) => ({ size: fs.statSync(file).size, sha256: sha256(file) });
Object.assign(entry, { url: MODEL.onnx }, describe(path.join(OUT, MODEL.onnx)));
if (COREML) entry.coreml = { files: filesUnder(path.join(OUT, MODEL.coreml)).map((rel) => ({ path: rel, url: `${MODEL.coreml}/${rel}`, ...describe(path.join(OUT, MODEL.coreml, rel)) })) };
const after = JSON.stringify(catalog, null, 1) + "\n";
if (after !== before || OUT !== HERE) fs.writeFileSync(catalogFile, after);
console.log(`${MODEL.onnx}: ${(entry.size / 1048576).toFixed(1)} MB${COREML ? `; ${MODEL.coreml}: ${entry.coreml.files.length} files` : ""}`);
console.log(after === before ? "models.json already lists these exact files." : `models.json${OUT === HERE ? "" : " (the copy in the output folder)"} now lists the new files' sizes and SHA-256.`);
console.log(`\nDone. An app build (app/: npm run ios, npm run android) packs the model from models/; the web player can import ${MODEL.onnx} with models.json under Settings → Models.`);
