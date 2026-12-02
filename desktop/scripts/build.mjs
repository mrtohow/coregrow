// One build for macOS and Windows. Run it on the platform you are building for
// (PyInstaller cannot cross-compile; GitHub Actions builds all three on its own machines).
//
//   node scripts/build.mjs              # bundle server + web UI + FFmpeg into desktop/build/
//   node scripts/build.mjs --package    # ...then make the installer: .dmg (macOS) or Setup .exe (Windows)
//   node scripts/build.mjs --arch arm64 # Apple Silicon (needs an arm64 Python, e.g. on an M-series Mac)
//
// Env overrides: PYTHON (interpreter with backend requirements + PyInstaller), FFMPEG_DIR (folder with
// ffmpeg/ffprobe; otherwise vendor/ffmpeg/<platform>-<arch>, fetched automatically).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DESK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(DESK, "..");
const IS_WIN = process.platform === "win32";
const has = (f) => process.argv.includes(`--${f}`);
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const ARCH = arg("arch", process.arch);
const API_PORT = 47800;  // must match main.js
const B = path.join(DESK, "build");
const exe = (n) => (IS_WIN ? `${n}.exe` : n);

function run(cmd, args, opts = {}) {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  // .cmd shims (npx on Windows) need a shell
  execFileSync(cmd, args, { stdio: "inherit", shell: IS_WIN && /\.cmd$/.test(cmd), ...opts });
}

function python() {
  if (process.env.PYTHON) return process.env.PYTHON;
  const cands = [
    path.join(ROOT, "..", ".tools", "venv", "bin", "python"),
    path.join(ROOT, "backend", ".venv", "Scripts", "python.exe"),
    path.join(ROOT, "backend", ".venv", "bin", "python"),
  ];
  return cands.find((p) => fs.existsSync(p)) || (IS_WIN ? "python" : "python3");
}

function ffmpegDir() {
  if (process.env.FFMPEG_DIR) return process.env.FFMPEG_DIR;
  const vendored = path.join(DESK, "vendor", "ffmpeg", `${process.platform}-${ARCH}`);
  if (!["ffmpeg", "ffprobe"].every((n) => fs.existsSync(path.join(vendored, exe(n))))) {
    run(process.execPath, [path.join(DESK, "scripts", "fetch-ffmpeg.mjs"), "--platform", process.platform, "--arch", ARCH]);
  }
  return vendored;
}

const npx = IS_WIN ? "npx.cmd" : "npx";

console.log(`==> Coregrow AI desktop build for ${process.platform}-${ARCH}`);
fs.rmSync(B, { recursive: true, force: true });
for (const d of ["web", "backend", "ffmpeg"]) fs.mkdirSync(path.join(B, d), { recursive: true });

// ---- web UI: Next.js standalone, pointed at the bundled server
console.log("==> web UI");
const FE = path.join(ROOT, "frontend");
fs.rmSync(path.join(FE, ".next-desktop"), { recursive: true, force: true });
run(npx, ["next", "build"], { cwd: FE, env: { ...process.env, NEXT_PUBLIC_API_URL: `http://127.0.0.1:${API_PORT}`, NEXT_DIST_DIR: ".next-desktop" } });
const SA = path.join(FE, ".next-desktop", "standalone");
if (!fs.existsSync(path.join(SA, "server.js"))) throw new Error("Next.js standalone server.js not found");
fs.cpSync(SA, path.join(B, "web"), { recursive: true });
fs.cpSync(path.join(FE, ".next-desktop", "static"), path.join(B, "web", ".next-desktop", "static"), { recursive: true });
fs.cpSync(path.join(FE, "public"), path.join(B, "web", "public"), { recursive: true });

// ---- server: PyInstaller one-folder bundle
console.log("==> server (PyInstaller)");
const BE = path.join(ROOT, "backend");
const work = path.join(DESK, ".pyi-work");
run(python(), ["-m", "PyInstaller", "--noconfirm", "--clean", "--log-level", "WARN",
  "--name", "coregrow-server", "--distpath", path.join(B, "backend"), "--workpath", work, "--specpath", work,
  "--paths", BE,
  "--add-data", `${path.join(BE, "alembic")}${path.delimiter}alembic`,
  "--collect-submodules", "app", "--collect-submodules", "uvicorn",
  "--collect-all", "celery", "--collect-all", "kombu", "--collect-all", "structlog",
  "--hidden-import", "email_validator",
  ...(ARCH !== process.arch && !IS_WIN ? ["--target-arch", ARCH] : []),
  path.join(DESK, "scripts", "server_entry.py")], { cwd: BE });

// ---- FFmpeg
console.log("==> FFmpeg");
const ff = ffmpegDir();
for (const n of ["ffmpeg", "ffprobe"]) {
  fs.copyFileSync(path.join(ff, exe(n)), path.join(B, "ffmpeg", exe(n)));
  if (!IS_WIN) fs.chmodSync(path.join(B, "ffmpeg", exe(n)), 0o755);
}
console.log("==> bundle ready in desktop/build");

// ---- installer
if (has("package")) {
  console.log("==> installer");
  const target = IS_WIN ? ["--win", `--${ARCH}`] : ["--mac", `--${ARCH}`];
  run(npx, ["electron-builder", ...target, "--publish", "never"], { cwd: DESK, env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false" } });
  for (const f of fs.readdirSync(path.join(DESK, "dist"))) if (/\.(dmg|exe)$/.test(f)) console.log(`   dist/${f}`);
}
