// server.js — static server for development (with gzip)
//
//   npm run serve       local only: http://localhost:8123
//   npm run serve:lan   on the local network: phones and tablets on the same Wi-Fi open https://<LAN address>:8123/player/
//
// On the local network, one port (8123) serves both HTTP and HTTPS: the first byte of a connection decides; 0x16 is a TLS handshake and goes to HTTPS,
// anything else to HTTP. So this machine still uses http://localhost:8123 and phones use https://<LAN address>:8123, with no second port to remember.
// Phones must use HTTPS: browsers only provide AudioWorklet on "secure pages" (HTTPS or localhost),
// so http://192.168.x.x opens the page but cannot play any sound.
// The certificate is self-signed (generated with openssl on first start, kept in .cert/, regenerated when the network address changes),
// so the first visit from a phone warns "Your connection is not private"; tap "Advanced → Proceed".
//
// Requests from the local network have two restrictions that local ones do not:
//   - no files or folders starting with . (such as the private key in .cert);
//   - no files reached through a symlink pointing outside the project (such as a test link to the Music folder).
import http from "node:http";
import https from "node:https";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import url from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = path.dirname(url.fileURLToPath(import.meta.url));
const REAL_ROOT = fs.realpathSync(ROOT);
const LAN = process.argv.includes("--lan") || process.env.LAN === "1";
const PORT = Number(process.env.PORT) || 8123;
const MIME = {
  ".js": "application/javascript", ".mjs": "application/javascript",
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".json": "application/json",
  ".png": "image/png", ".ico": "image/x-icon", ".wav": "audio/wav",
  ".wasm": "application/wasm", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".mp3": "audio/mpeg", ".flac": "audio/flac",
};
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const inside = (dir, file) => file === dir || file.startsWith(dir + path.sep);

function handler(req, res) {
  let p;
  try { p = decodeURIComponent(new URL(req.url, "http://x").pathname); }
  catch { res.writeHead(400); return res.end("bad url"); }
  if (p.includes("\0")) { res.writeHead(400); return res.end("bad url"); }      // the file system calls below throw on a NUL in a path
  if (p.endsWith("/")) p += "index.html";          // /player/ → player/index.html
  const fp = path.normalize(path.join(ROOT, p));
  const deny = () => { res.writeHead(403, { "Content-Type": "text/plain" }); res.end("forbidden"); };
  if (!inside(ROOT, fp)) return deny();
  if (!LOOPBACK.has(req.socket.remoteAddress)) {    // from the local network: no hidden files, no files linked from outside the project
    if (path.relative(ROOT, fp).split(path.sep).some((seg) => seg.startsWith("."))) return deny();
    try { if (!inside(REAL_ROOT, fs.realpathSync(fp))) return deny(); } catch { /* the file does not exist: answered with 404 below */ }
  }
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("404 " + p); }
    const ext = path.extname(fp).toLowerCase();
    const headers = { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-cache" };
    if ([".js", ".mjs", ".css", ".html", ".json"].includes(ext) &&
        (req.headers["accept-encoding"] || "").includes("gzip")) {
      const gz = zlib.gzipSync(data);
      headers["Content-Encoding"] = "gzip";
      headers["Content-Length"] = gz.length;
      res.writeHead(200, headers);
      return res.end(gz);
    }
    headers["Content-Length"] = data.length;
    res.writeHead(200, headers);
    res.end(data);
  });
}

/** this machine's IPv4 address on the local network */
function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === "IPv4" && !a.internal).map((a) => a.address);
}

/** self-signed certificate (.cert/): regenerated with openssl when missing or when the LAN address changed. Returns { key, cert }, or null if it cannot be generated */
function ensureCert(ips) {
  const dir = path.join(ROOT, ".cert"), keyFile = path.join(dir, "key.pem"), certFile = path.join(dir, "cert.pem"), forFile = path.join(dir, "for.txt");
  const want = ["localhost", "127.0.0.1", ...ips].join(",");
  let have = "";
  try { have = fs.readFileSync(forFile, "utf8").trim(); } catch {}
  let fresh = false;                                 // made for 365 days: one older than 300 is made again
  try { fresh = Date.now() - fs.statSync(certFile).mtimeMs < 300 * 86400e3; } catch {}
  if (have !== want || !fresh || !fs.existsSync(keyFile)) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const san = ["DNS:localhost", "IP:127.0.0.1", ...ips.map((ip) => "IP:" + ip)].join(",");
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "365", "-keyout", keyFile, "-out", certFile,
        "-subj", "/CN=ProStretch (local dev)", "-addext", "subjectAltName=" + san], { stdio: "ignore" });
      fs.chmodSync(keyFile, 0o600);
      fs.writeFileSync(forFile, want + "\n");
    } catch (err) {
      console.log("failed to create the HTTPS certificate (needs openssl): " + err.message);
      return null;
    }
  }
  return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
}

const onError = (err) => { console.log(`:${PORT} failed to start: ${err.code === "EADDRINUSE" ? "port already in use" : err.message}`); process.exitCode = 1; };
const plain = http.createServer(handler);

if (!LAN) {
  plain.on("error", onError).listen(PORT, "127.0.0.1", () => console.log(`static server on :${PORT} (this machine only), root=${ROOT}`));
} else {
  const ips = lanAddresses(), tls = ensureCert(ips);
  const secure = tls ? https.createServer(tls, handler) : null;
  // two protocols on one port: route by the first byte to HTTP or HTTPS (pushing the bytes read back, then handing over the connection)
  net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (first) => {
      socket.pause();
      const target = first[0] === 0x16 && secure ? secure : plain;
      socket.unshift(first);
      target.emit("connection", socket);
      process.nextTick(() => socket.resume());
    });
  }).on("error", onError).listen(PORT, "0.0.0.0", () => {
    console.log(`static server on :${PORT} (local network), root=${ROOT}`);
    console.log(`this machine: http://localhost:${PORT}/player/`);
    if (!secure) return console.log("no HTTPS: phones can open the page but cannot play sound");
    console.log("phones and tablets (the first time, accept the certificate warning: \"Advanced → Proceed\"):");
    for (const ip of ips) console.log(`  https://${ip}:${PORT}/player/`);
    if (!ips.length) console.log("  (no local network address found: is this machine offline?)");
  });
}
