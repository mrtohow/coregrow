// Downloads a pinned, static FFmpeg + ffprobe for the platform being built into desktop/vendor/ffmpeg/<platform>-<arch>/.
//   node scripts/fetch-ffmpeg.mjs [--platform darwin|win32] [--arch x64|arm64]
// Builds include the hardware encoders CoreGrow tests at start-up:
//   macOS: VideoToolbox.  Windows: NVENC/CUDA (NVIDIA), AMF (AMD), QSV (Intel), D3D11VA.
// Licences: these are GPL builds. Fine for private use; check before redistributing the app.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DESK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const platform = arg("platform", process.platform);
const arch = arg("arch", process.arch);

const SOURCES = {
  "darwin-x64": { // evermeet.cx static builds (Intel)
    ffmpeg: "https://evermeet.cx/ffmpeg/ffmpeg-9.1.zip",
    ffprobe: "https://evermeet.cx/ffmpeg/ffprobe-9.1.zip",
  },
  "darwin-arm64": { // martin-riedl.de static builds (Apple Silicon), pinned release
    ffmpeg: "https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffmpeg.zip",
    ffprobe: "https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffprobe.zip",
  },
  "win32-x64": { // gyan.dev "full" build (NVENC, AMF, QSV, D3D11VA), pinned release on GitHub
    bundle: "https://github.com/GyanD/codexffmpeg/releases/download/7.1/ffmpeg-7.1-full_build.zip",
  },
};

const key = `${platform}-${arch}`;
const src = SOURCES[key];
if (!src) { console.error(`No FFmpeg source for ${key}. Set FFMPEG_DIR to a folder containing ffmpeg and ffprobe.`); process.exit(1); }
const out = path.join(DESK, "vendor", "ffmpeg", key);
const exe = (n) => (platform === "win32" ? `${n}.exe` : n);
if (["ffmpeg", "ffprobe"].every((n) => fs.existsSync(path.join(out, exe(n))))) { console.log(`FFmpeg already present: ${out}`); process.exit(0); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cg-ffmpeg-"));  // untrusted archives: unpacked in their own empty folder
async function download(url, file) {
  // build servers share IPs, so mirrors sometimes answer 429/5xx: wait and retry (30 s, 60 s, 120 s, 240 s)
  for (let attempt = 1; ; attempt++) {
    console.log(`downloading ${url}${attempt > 1 ? ` (attempt ${attempt})` : ""}`);
    let res;
    try { res = await fetch(url, { redirect: "follow" }); } catch (e) { res = { ok: false, status: e.code || "network error" }; }
    if (res.ok) { fs.writeFileSync(file, Buffer.from(await res.arrayBuffer())); return; }
    const retryable = res.status === 429 || res.status >= 500 || typeof res.status !== "number";
    if (!retryable || attempt === 5) throw new Error(`${url}: HTTP ${res.status}`);
    const wait = 30 * 2 ** (attempt - 1);
    console.log(`  HTTP ${res.status}; retrying in ${wait} s`);
    await new Promise((r) => setTimeout(r, wait * 1000));
  }
}
function unzip(zip, dest) {
  fs.mkdirSync(dest, { recursive: true });
  // bsdtar unpacks .zip and is built into macOS and Windows 10+. On Windows, call it by full path: a GNU tar
  // from Git Bash earlier on PATH reads "C:\..." as a remote host and fails.
  const tar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
  execFileSync(tar, ["-xf", zip, "-C", dest]);
}
function find(dir, name) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const f = find(p, name); if (f) return f; } else if (e.name === name) return p;
  }
  return null;
}

fs.mkdirSync(out, { recursive: true });
if (src.bundle) {
  const zip = path.join(tmp, "ffmpeg.zip");
  await download(src.bundle, zip);
  unzip(zip, path.join(tmp, "x"));
  for (const n of ["ffmpeg", "ffprobe"]) fs.copyFileSync(find(path.join(tmp, "x"), exe(n)), path.join(out, exe(n)));
} else {
  for (const n of ["ffmpeg", "ffprobe"]) {
    const zip = path.join(tmp, `${n}.zip`);
    await download(src[n], zip);
    unzip(zip, path.join(tmp, n));
    fs.copyFileSync(find(path.join(tmp, n), exe(n)), path.join(out, exe(n)));
  }
}
for (const n of ["ffmpeg", "ffprobe"]) {
  const f = path.join(out, exe(n));
  if (platform !== "win32") fs.chmodSync(f, 0o755);
  if (platform === process.platform && arch === process.arch) {
    console.log(execFileSync(f, ["-hide_banner", "-version"]).toString().split("\n")[0]);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`FFmpeg ready: ${out}`);
