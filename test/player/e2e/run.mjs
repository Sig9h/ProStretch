// run.mjs — runs ProStretch's end-to-end tests (in a real browser, from pressing buttons to checking results).
//   node test/player/e2e/run.mjs              all
//   node test/player/e2e/run.mjs playback export   only those whose names contain these words (file or test name)
//   E2E_HEADED=1 node test/player/e2e/run.mjs run with a visible window (to watch what it does)
//   E2E_SHUFFLE=1 (or a number as the seed)  shuffle the order of tests; tests must not depend on each other, so any order gives the same result
//   E2E_REPEAT=3                          run the whole suite several times in a row; every run should give the same result (one run leaves nothing that affects the next)
//   E2E_RETRY=2                           a failing test is run again, up to this many times, on a fresh page; one that then passes counts as passed and is marked
//                                         (for slow shared machines, where a test about timing can lose a race; the first failure is still printed)
// Each test gets a clean page (storage cleared). Uncaught errors on the page also count as failures. A screenshot is taken on failure, with its path printed after the result.
// A test that cannot run on this machine calls skip(reason) from util.mjs: it is listed as [SKIP] and counted apart from the passes.
// tests live in *.spec.mjs in the same folder: export default (test) => { test("name", async ({ page, open }) => { … }); }
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import url from "node:url";
import { start, sleep, openPlayer } from "./harness.mjs";

const DIR = path.dirname(url.fileURLToPath(import.meta.url));
const filters = process.argv.slice(2);
const TIMEOUT = Number(process.env.E2E_TIMEOUT) || 90000;

const cases = [];
for (const f of fs.readdirSync(DIR).filter((f) => f.endsWith(".spec.mjs")).sort()) {
  const mod = await import(url.pathToFileURL(path.join(DIR, f)).href);
  mod.default((name, fn, opts = {}) => cases.push({ file: f.replace(".spec.mjs", ""), name, fn, opts }));
}
const chosen = cases.filter((c) => !filters.length || filters.some((k) => c.name.includes(k) || c.file.includes(k)));
if (!chosen.length) { console.log("no matching tests"); process.exit(1); }
if (process.env.E2E_SHUFFLE) {
  let seed = Number(process.env.E2E_SHUFFLE) > 1 ? Number(process.env.E2E_SHUFFLE) : Date.now() % 100000;
  console.log(`shuffled order (seed ${seed}; to reproduce use E2E_SHUFFLE=${seed})`);
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let i = chosen.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [chosen[i], chosen[j]] = [chosen[j], chosen[i]]; }
}
const REPEAT = Math.max(1, Number(process.env.E2E_REPEAT) || 1);
const RETRY = Math.max(0, Number(process.env.E2E_RETRY) || 0);

let env;
try { env = await start({ headless: process.env.E2E_HEADED !== "1" }); }
catch (err) {
  if (err.code === "NO_CHROME") { console.log("skipping the end-to-end tests: no Chrome found on this machine (CHROME_PATH can point to it)"); process.exit(0); }
  throw err;
}
let pass = 0, skips = 0, retried = 0; const failed = [];
const t00 = Date.now();
for (let round = 1; round <= REPEAT; round++) {
if (REPEAT > 1) console.log(`—— round ${round} ——`);
for (const c of chosen) for (let tries = 0; ; tries++) {
  const page = await env.newPage(c.opts.viewport);
  /** open the player: muted, with the UI in Chinese by default (the text the tests compare is Chinese); ready, with the test helpers attached (window.T) */
  const open = (query = "", { lang = "zh" } = {}) => openPlayer(page, { query, lang });
  const t0 = Date.now(); let error = null, skipped = null;
  try {
    await Promise.race([c.fn({ page, open, env, sleep }), new Promise((_, rej) => setTimeout(() => rej(new Error(`did not finish within ${TIMEOUT / 1000} s`)), TIMEOUT))]);
    const allowed = c.opts.allowErrors || [];
    const errs = page.errors.filter((e) => !allowed.some((r) => r.test(e)));
    if (errs.length) error = new Error("errors on the page:\n      " + [...new Set(errs)].slice(0, 5).join("\n      "));
  } catch (err) {
    if (err && err.code === "E2E_SKIP") skipped = err.message;
    else {
      error = err;
      // the test itself failed: if errors also surfaced on the page, they are probably the cause, so print them too
      if (page.errors.length) error = new Error(`${err.message}\nerrors on the page:\n      ${[...new Set(page.errors)].slice(0, 5).join("\n      ")}`);
    }
  }
  const ms = Date.now() - t0;
  if (skipped != null) { skips++; console.log(`  [SKIP] ${c.file} › ${c.name}  (${skipped})`); }
  else if (error) {
    let shot = "";
    try { shot = await page.screenshot(path.join(os.tmpdir(), `prostretch-e2e-${c.file}-${cases.indexOf(c)}.png`)); } catch { /* the page is already gone */ }
    const again = tries < RETRY;
    if (!again) failed.push(c);
    console.log(`  [${again ? "RETRY" : "FAIL"}] ${c.file} › ${c.name}  (${ms} ms)\n      ${String(error.message).split("\n").join("\n      ")}${shot ? `\n      screenshot: ${shot}` : ""}`);
    await page.close();
    if (again) continue;
    break;
  } else { pass++; if (tries) retried++; console.log(`  [PASS] ${c.file} › ${c.name}  (${ms} ms${tries ? `, on try ${tries + 1}` : ""})`); }
  await page.close();
  break;
}
}
await env.stop();
console.log(`\nend to end: ${REPEAT > 1 ? `${REPEAT} rounds, ` : ""}${pass} passed${retried ? ` (${retried} only on a retry)` : ""}, ${failed.length} failed${skips ? `, ${skips} skipped` : ""}, in ${((Date.now() - t00) / 1000).toFixed(1)} s`);
process.exit(failed.length ? 1 : 0);
