// harness.mjs — the base for ProStretch's end-to-end tests: starts a static server, opens a headless Chrome and drives the page over the debugging protocol (CDP).
// No third-party packages: Node 22 has WebSocket built in, and the protocol is spoken directly.
//
//   const env = await start();                    // server + browser
//   const page = await env.newPage();             // a clean page (storage cleared, phone-sized window)
//   await openPlayer(page);                       // the player: muted, ready, with the in-page helpers attached (the tests and the tools built on this all start here)
//   await page.eval(() => window.__player.lib.tracks.length);      // run a function in the page and get its return value (may be async)
//   await page.click("#play");                    // a real mouse click (through the browser's input pipeline; the page receives pointer events)
//   await page.longPress(".row", 700);
//   page.errors                                   // errors that surfaced on the page (uncaught exceptions, console.error)
//   await env.stop();
//
// However the process ends (stop(), an uncaught error, Ctrl-C, a kill signal), the browser, the server and the browser's temporary profile go with it.
// Chrome not found (on another machine): start() throws "NO_CHROME", and run.mjs explains and skips. CHROME_PATH can point to the browser.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import url from "node:url";

const ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../../..");
const CHROMES = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].filter(Boolean);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.unref(); s.on("error", reject); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

/** one CDP connection (one per page). send(method, params) → result; on(event, callback) */
class Cdp {
  constructor(wsUrl) { this.ws = new WebSocket(wsUrl); this.id = 0; this.waiting = new Map(); this.handlers = new Map(); this.closed = false; }
  open() {
    return new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(this), { once: true });
      this.ws.addEventListener("error", (e) => reject(new Error("CDP: " + (e.message || "cannot connect"))), { once: true });
      this.ws.addEventListener("close", () => { this.closed = true; for (const w of this.waiting.values()) w.reject(new Error("CDP: connection lost")); this.waiting.clear(); });
      this.ws.addEventListener("message", (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id != null) { const w = this.waiting.get(m.id); if (!w) return; this.waiting.delete(m.id); m.error ? w.reject(new Error(`${w.method}: ${m.error.message}`)) : w.resolve(m.result); }
        else for (const h of this.handlers.get(m.method) || []) h(m.params);
      });
    });
  }
  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error("CDP: connection lost"));
    const id = ++this.id;
    return new Promise((resolve, reject) => { this.waiting.set(id, { resolve, reject, method }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  on(event, fn) { if (!this.handlers.has(event)) this.handlers.set(event, []); this.handlers.get(event).push(fn); }
  once(event) { return new Promise((resolve) => { const list = this.handlers.get(event) || []; const h = (p) => { list.splice(list.indexOf(h), 1); resolve(p); }; list.push(h); this.handlers.set(event, list); }); }
  close() { try { this.ws.close(); } catch { /* already closed */ } }
}

// noise on the page that is not an error: the browser refusing vibration before the page was tapped; WebGL notices in a headless browser without a GPU
const NOISE = [/navigator\.vibrate/, /WebGL/i, /GPU stall/i, /Automatic fallback to software/i, /favicon/];

// KeyboardEvent.code for the keys that are typed as one character (letters and digits are derived)
const KEY_CODES = { " ": "Space", "-": "Minus", "=": "Equal", "[": "BracketLeft", "]": "BracketRight", ",": "Comma", ".": "Period", "/": "Slash", ";": "Semicolon", "'": "Quote", "\\": "Backslash", "`": "Backquote" };
const codeOf = (key) => (key.length !== 1 ? key : /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : /[0-9]/.test(key) ? `Digit${key}` : KEY_CODES[key] || "");

export class Page {
  constructor(cdp, base, targetId, debugPort) { Object.assign(this, { cdp, base, targetId, debugPort }); this.errors = []; this.onClose = null; }
  async init({ width = 402, height = 874 } = {}) {
    const c = this.cdp;
    await c.send("Page.enable"); await c.send("Runtime.enable"); await c.send("Log.enable");
    await c.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false });
    c.on("Runtime.exceptionThrown", (p) => { const d = p.exceptionDetails, text = (d.exception && (d.exception.description || d.exception.value)) || d.text; this.errors.push(String(text).split("\n").slice(0, 3).join(" | ")); });
    c.on("Runtime.consoleAPICalled", (p) => {
      if (p.type !== "error") return;
      const text = p.args.map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type)).join(" ");
      if (!NOISE.some((r) => r.test(text))) this.errors.push("console.error: " + text.slice(0, 300));
    });
    c.on("Log.entryAdded", (p) => { const e = p.entry; if (e.level === "error" && !NOISE.some((r) => r.test(e.text)) && !/Failed to load resource/.test(e.text)) this.errors.push(`${e.source}: ${e.text}`.slice(0, 300)); });
    return this;
  }
  /** open an address (a path relative to the server) and wait for the page's load event */
  async goto(p) {
    const loaded = this.cdp.once("Page.loadEventFired");
    await this.cdp.send("Page.navigate", { url: p.startsWith("http") ? p : this.base + p });
    await loaded;
  }
  async reload() { const loaded = this.cdp.once("Page.loadEventFired"); await this.cdp.send("Page.reload", { ignoreCache: true }); await loaded; }
  /** clear everything this site has stored (localStorage, IndexedDB, caches) */
  async clearStorage() { await this.cdp.send("Storage.clearDataForOrigin", { origin: this.base, storageTypes: "all" }); }
  /**
   * Run in the page: fn may be a function (arguments passed as JSON) or a piece of code. Functions may be async; their result is awaited.
   * The return value must be JSON-serialisable. If the page throws, this throws too (with the page's message)
   */
  async eval(fn, ...args) {
    const expression = typeof fn === "function" ? `(${fn.toString()})(...${JSON.stringify(args)})` : String(fn);
    const r = await this.cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) { const d = r.exceptionDetails; throw new Error("error in the page: " + String((d.exception && (d.exception.description || d.exception.value)) || d.text).split("\n").slice(0, 4).join("\n")); }
    return r.result.value;
  }
  /** wait until a condition in the page holds (fn returns truthy). Throws on timeout, with what describing what it waited for */
  async waitFor(fn, { timeout = 8000, what = "", args = [] } = {}) {
    const t0 = Date.now();
    for (;;) {
      const v = await this.eval(fn, ...args);
      if (v) return v;
      if (Date.now() - t0 > timeout) throw new Error(`waited ${timeout} ms in vain for: ${what || fn.toString().slice(0, 120)}`);
      await sleep(60);
    }
  }
  /** where an element's centre is (viewport coordinates). Invisible / missing → throws. It is scrolled into view first and waited on until it stops moving (much of the UI slides in or moves over; clicking before it settles hits something else) */
  async center(selector) {
    const measure = () => this.eval((sel) => {
      const el = typeof sel === "string" ? document.querySelector(sel) : null;
      if (!el) return { missing: true };
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
      const b = el.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height, hidden: el.hidden || getComputedStyle(el).visibility === "hidden" || getComputedStyle(el).display === "none" };
    }, selector);
    let r = await measure();
    for (let i = 0; i < 25 && !r.missing; i++) {
      await sleep(70);
      const n = await measure();
      const still = !n.missing && Math.abs(n.x - r.x) < 0.5 && Math.abs(n.y - r.y) < 0.5 && Math.abs(n.w - r.w) < 0.5 && Math.abs(n.h - r.h) < 0.5;
      r = n;
      if (still) break;
    }
    if (r.missing) throw new Error(`no ${selector} on the page`);
    if (r.hidden || !(r.w > 0 && r.h > 0)) throw new Error(`${selector} is not visible (cannot be tapped)`);
    return r;
  }
  async mouse(type, x, y, extra = {}) { await this.cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1, pointerType: "mouse", ...extra }); }
  /** a real tap (press, release). target = a selector, or { x, y } */
  async click(target, { hold = 30 } = {}) {
    const p = typeof target === "string" ? await this.center(target) : target;
    await this.mouse("mouseMoved", p.x, p.y, { buttons: 0 });
    await this.mouse("mousePressed", p.x, p.y);
    await sleep(hold);
    await this.mouse("mouseReleased", p.x, p.y);
  }
  /** hold still for ms milliseconds, then release (long-press menus) */
  async longPress(target, ms = 700) { await this.click(target, { hold: ms }); }
  /** press and drag: from target's centre by (dx, dy), in steps steps */
  async drag(target, dx, dy, { steps = 8, hold = 30 } = {}) {
    const p = typeof target === "string" ? await this.center(target) : target;
    await this.mouse("mouseMoved", p.x, p.y, { buttons: 0 });
    await this.mouse("mousePressed", p.x, p.y);
    await sleep(hold);
    for (let i = 1; i <= steps; i++) { await this.mouse("mouseMoved", p.x + (dx * i) / steps, p.y + (dy * i) / steps); await sleep(12); }
    await this.mouse("mouseReleased", p.x + dx, p.y + dy);
  }
  /** press a key ("Space", "ArrowRight", "Escape", "d", "=", "]"…); code defaults to the key's place on a US keyboard */
  async key(key, { code = codeOf(key), modifiers = 0 } = {}) {
    const text = key.length === 1 ? key : key === "Space" ? " " : undefined, k = key === "Space" ? " " : key;
    await this.cdp.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key: k, code, text, modifiers, windowsVirtualKeyCode: key === "Space" ? 32 : key === "Escape" ? 27 : key === "Enter" ? 13 : undefined });
    await this.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, modifiers });
  }
  /** save a screenshot (for investigating problems) */
  async screenshot(file) { const r = await this.cdp.send("Page.captureScreenshot", { format: "png" }); fs.writeFileSync(file, Buffer.from(r.data, "base64")); return file; }
  async close() { if (this.onClose) this.onClose(); this.cdp.close(); try { await fetch(`http://127.0.0.1:${this.debugPort}/json/close/${this.targetId}`); } catch { /* the browser is already gone */ } }
}

/**
 * Open the player in a page: muted, no downloads, no real separation models (?mute=1&fakesep=1), the UI language set before it starts (the text the tests compare is Chinese).
 * Waits until the player is ready, then attaches the in-page helpers (window.T, see in-page.js). Calling it again reloads the player; settings already stored are kept.
 */
export async function openPlayer(page, { query = "", lang = "zh", timeout = 8000 } = {}) {
  if (lang) { await page.goto("/player/theme-boot.js"); await page.eval((l) => { const k = "prostretch-settings", s = JSON.parse(localStorage.getItem(k) || "{}"); if (!s.lang) { s.lang = l; localStorage.setItem(k, JSON.stringify(s)); } }, lang); }
  await page.goto(`/player/index.html?mute=1&fakesep=1${query ? "&" + query : ""}`);
  await page.waitFor(() => !!window.__player, { what: "player start-up", timeout });
  await page.eval(async () => { await import("/test/player/e2e/in-page.js"); window.__playerNoDownload = true; window.__player.mute(true); });
}

// Environments still running. They are taken down when the process ends for any reason: Node runs "exit" listeners after an uncaught error too,
// and the signals that would end the process without them are turned into an ordinary exit.
const running = new Set();
const SIGNALS = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 };
let hooked = false;
function hookExit() {
  if (hooked) return;
  hooked = true;
  process.once("exit", () => { for (const env of running) env.kill(); });
  for (const [name, number] of Object.entries(SIGNALS)) process.once(name, () => process.exit(128 + number));
}
const exited = (child, ms) => (child.exitCode !== null || child.signalCode !== null ? Promise.resolve(true) : new Promise((resolve) => { const t = setTimeout(() => resolve(false), ms); child.once("exit", () => { clearTimeout(t); resolve(true); }); }));
const removeProfile = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* something still holds it: left to the system's temp cleanup */ } };

/** start the server and the browser. Returns { base, root, profile (the browser's temporary profile folder), newPage(), stop() } */
export async function start({ headless = true } = {}) {
  const chrome = CHROMES.find((p) => fs.existsSync(p));
  if (!chrome) { const e = new Error("NO_CHROME"); e.code = "NO_CHROME"; throw e; }
  const port = await freePort(), base = `http://127.0.0.1:${port}`, pages = new Set();
  // what there is to take down, filled in as it is started; kill() is synchronous so it can run while the process is exiting
  const parts = { server: null, browser: null, profile: null };
  const handle = { kill() { running.delete(handle); for (const child of [parts.browser, parts.server]) if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); if (parts.profile) removeProfile(parts.profile); } };
  hookExit(); running.add(handle);
  try {
    const server = parts.server = spawn(process.execPath, [path.join(ROOT, "server.js")], { env: { ...process.env, PORT: String(port), LAN: "" }, stdio: ["ignore", "pipe", "pipe"] });
    let serverLog = ""; server.stdout.on("data", (d) => (serverLog += d)); server.stderr.on("data", (d) => (serverLog += d));
    for (let i = 0; ; i++) { try { const r = await fetch(base + "/player/index.html"); if (r.ok) break; } catch { /* not up yet */ } if (i > 100) throw new Error("the server did not start: " + serverLog); await sleep(50); }
    const profile = parts.profile = fs.mkdtempSync(path.join(os.tmpdir(), "prostretch-e2e-"));
    parts.browser = spawn(chrome, [headless ? "--headless=new" : "", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions",
      "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--window-size=420,900", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
      "--disable-features=Translate,MediaRouter", "about:blank"].filter(Boolean), { stdio: "ignore" });
    let debugPort = 0;
    for (let i = 0; ; i++) {
      try { debugPort = Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]); if (debugPort) break; } catch { /* not written yet */ }
      if (i > 200) throw new Error("the browser did not start");
      await sleep(50);
    }
    return {
      base, root: ROOT, profile,
      /** a new page: with storage cleared */
      async newPage(opts) {
        const t = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: "PUT" })).json();
        const page = await new Page(await new Cdp(t.webSocketDebuggerUrl).open(), base, t.id, debugPort).init(opts);
        await page.clearStorage();
        pages.add(page); page.onClose = () => pages.delete(page);
        return page;
      },
      /** close everything: the browser is asked to quit and waited for, so the profile can be removed once it has let go of it */
      async stop() {
        for (const p of pages) p.cdp.close();
        pages.clear();
        parts.browser.kill(); parts.server.kill();
        await Promise.all([exited(parts.browser, 3000), exited(parts.server, 3000)]);
        handle.kill();      // whatever did not quit in time is killed; the profile is removed
      },
    };
  } catch (err) { handle.kill(); throw err; }
}
export { sleep };
