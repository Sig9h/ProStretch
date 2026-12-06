// is chunked decoding (not decoding whole songs into memory) right: for each format a freshly made file, read in chunks and compared sample by sample with "decoding the whole file in the browser".
// The test files are converted from a synthetic WAV with the local ffmpeg (kept in .fixtures/, deleted afterwards). The ffmpeg used is the one the FFMPEG
// environment variable names, else the first on PATH, else one of the usual install places; without any, the test is reported as skipped.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { assert, skip } from "./util.mjs";
import { wav } from "./in-page.js";

const FFMPEG = [process.env.FFMPEG, ...(process.env.PATH || "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg")),
  "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].find((p) => p && fs.existsSync(p)) || null;
// [file name, ffmpeg arguments, kind of reader, lossless]
const FORMATS = [
  ["t16.wav", ["-c:a", "pcm_s16le"], "wav", true], ["t24.wav", ["-c:a", "pcm_s24le"], "wav", true], ["tf32.wav", ["-c:a", "pcm_f32le"], "wav", true],
  ["t.flac", ["-c:a", "flac"], "flac", true], ["t44.flac", ["-ar", "44100", "-c:a", "flac"], "flac", true],
  ["t.m4a", ["-c:a", "aac", "-b:a", "160k"], "aac", false], ["t.mp3", ["-c:a", "libmp3lame", "-b:a", "192k"], "mp3", false],
  ["t.opus", ["-c:a", "libopus", "-b:a", "128k"], "opus", false], ["t.ogg", ["-c:a", "vorbis", "-strict", "-2", "-q:a", "5"], "vorbis", false],
  // six seconds of digital silence before the sound: where the alignment is normally measured there is nothing to compare, so it must be measured further in
  ["lead.mp3", ["-af", "adelay=6000:all=1", "-c:a", "libmp3lame", "-b:a", "192k"], "mp3", false], ["lead.m4a", ["-af", "adelay=6000:all=1", "-c:a", "aac", "-b:a", "160k"], "aac", false],
];

export default (test) => {
  test("every format: what is read in chunks equals decoding the whole file (aligned, same length)", async ({ page, open, env }) => {
    if (!FFMPEG) skip("no ffmpeg on this machine; FFMPEG can point to one");
    const dir = path.join(env.root, "test/player/e2e/.fixtures");
    fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
    try {
      fs.writeFileSync(path.join(dir, "src.wav"), Buffer.from(wav({ sec: 40, bpm: 120, rate: 48000, toneAmp: 0.3 })));
      const made = [];
      for (const [name, args, kind, lossless] of FORMATS) {
        try { execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-i", path.join(dir, "src.wav"), "-map_metadata", "-1", ...args, path.join(dir, name)], { stdio: "pipe" }); made.push({ name, kind, lossless }); }
        catch { console.log(`      (this machine's ffmpeg cannot encode ${name}: skipping this one)`); }
      }
      assert.ok(made.length >= 5, "at least five can be made");
      await open();
      const rows = await page.eval(async (names) => { const { compare } = await import("/test/player/chunk-compare.js"); return compare(names.map((n) => "/test/player/e2e/.fixtures/" + n)); }, made.map((m) => m.name));
      for (const [i, m] of made.entries()) {
        const r = rows[i], what = `${m.name}: ${JSON.stringify(r)}`;
        assert.equal(r.error, undefined, what);
        assert.equal(r.kind, m.kind, "takes this format's chunked reader — " + what);
        if (m.lossless) { assert.equal(r.lenDiff, 0, "same length — " + what); assert.ok(r.relErr < 1e-9, "lossless must be identical — " + what); }
        else { assert.ok(Math.abs(r.lenDiff) <= 1152, "length differs by less than a frame — " + what); assert.ok(r.relErr < 0.02 && ["", "0"].includes(r.shift), "aligned, error far below the signal — " + what); }
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
};
