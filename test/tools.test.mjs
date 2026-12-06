// tools.test.mjs — the development server and the style-sheet formatter, run as the commands they are.
//   node test/tools.test.mjs
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { formatCss } from "../tools/format-css.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0; const failures = [];
function ok(name, cond, detail = "") {
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${name}${detail ? "  " + detail : ""}`);
  cond ? pass++ : (fail++, failures.push(name));
}
const section = (t) => console.log(`\n===== ${t} =====`);

section("development server: odd addresses get an answer, not a crash");
{
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const server = spawn(process.execPath, ["server.js"], { cwd: ROOT, env: { ...process.env, PORT: String(port), LAN: "" }, stdio: ["ignore", "pipe", "pipe"] });
  let exited = null; server.on("exit", (code) => { exited = code; });
  try {
    await new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error("the server did not start")), 10000); server.stdout.on("data", (d) => { if (/static server/.test(String(d))) { clearTimeout(t); resolve(); } }); });
    // the request line as typed: fetch() would tidy the address before sending it
    const get = (target) => new Promise((resolve) => {
      const s = net.connect(port, "127.0.0.1", () => s.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`));
      let text = ""; s.on("data", (d) => { text += d; }); s.on("close", () => resolve(Number((/^HTTP\/1\.1 (\d+)/.exec(text) || [])[1]) || 0)); s.on("error", () => resolve(0));
    });
    ok("the player's page", await get("/player/") === 200);
    ok("a NUL in the address: 400", await get("/%00") === 400 && await get("/player/%00.js") === 400);
    ok("an address that cannot be decoded: 400", await get("/%E0%A4%A") === 400);
    ok("climbing out of the folder: refused", [403, 404].includes(await get("/..%2f..%2fetc/passwd")) && [403, 404].includes(await get("/player/../../etc/passwd")));
    ok("no such file: 404", await get("/player/no-such-file.js") === 404);
    ok("and it is still running after all of that", exited === null && await get("/player/index.html") === 200);
  } finally { server.kill(); }
}

section("style-sheet formatter: a file it cannot read to the end is left alone");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prostretch-css-"));
  try {
    const cases = { "open-block.css": ".a { color: blue;\n.b { color: green; }\n", "open-comment.css": ".a { color: blue; }\n/* never closed\n.b { color: green; }\n", "stray-brace.css": ".a { color: blue; }\n}\n.b { color: green; }\n" };
    for (const [name, text] of Object.entries(cases)) {
      const f = path.join(dir, name); fs.writeFileSync(f, text);
      let threw = false; try { formatCss(text); } catch { threw = true; }
      const run = spawnSync(process.execPath, [path.join(ROOT, "tools/format-css.mjs"), f], { encoding: "utf8" });
      ok(`${name}: reported, exit code 1, the file untouched`, threw && run.status === 1 && /cannot read/.test(run.stdout) && fs.readFileSync(f, "utf8") === text, run.stdout.trim().slice(0, 80));
    }
    const untidy = path.join(dir, "untidy.css"), text = ".a{color:blue;margin:0}\n";
    fs.writeFileSync(untidy, text);
    const check = spawnSync(process.execPath, [path.join(ROOT, "tools/format-css.mjs"), "--check", untidy], { encoding: "utf8" });
    ok("--check on an untidy file: says so, exit code 1, writes nothing", check.status === 1 && /needs reformatting/.test(check.stdout) && fs.readFileSync(untidy, "utf8") === text);
    const write = spawnSync(process.execPath, [path.join(ROOT, "tools/format-css.mjs"), untidy], { encoding: "utf8" }), after = fs.readFileSync(untidy, "utf8");
    ok("without --check it is rewritten, and formatting the result again changes nothing", write.status === 0 && after !== text && formatCss(after) === after && /color:\s*blue/.test(after));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

console.log(fail ? `\nsome failed  (${pass} passed, ${fail} failed)\n  ${failures.join("\n  ")}` : `\nall passed  (${pass} passed, 0 failed)`);
if (fail) process.exitCode = 1;
