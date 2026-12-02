// Smoke test of the bundled server in desktop/build (same on macOS and Windows; CI runs it after building):
// fresh data folder → migrations → first-run owner setup → hardware detection → FFmpeg → clean stop.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DESK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IS_WIN = process.platform === "win32";
const PORT = 47890;
const API = `http://127.0.0.1:${PORT}/api/v1`;
const data = fs.mkdtempSync(path.join(os.tmpdir(), "cg-smoke-"));
const ff = path.join(DESK, "build", "ffmpeg");
const bin = path.join(DESK, "build", "backend", "coregrow-server", IS_WIN ? "coregrow-server.exe" : "coregrow-server");

const server = spawn(bin, [], {
  env: { ...process.env, COREGROW_DATA_DIR: data, COREGROW_API_PORT: String(PORT),
         FFMPEG_PATH: path.join(ff, IS_WIN ? "ffmpeg.exe" : "ffmpeg"), FFPROBE_PATH: path.join(ff, IS_WIN ? "ffprobe.exe" : "ffprobe") },
  stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
});
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));

let cookie = "";
async function call(p, opts = {}) {
  const r = await fetch(API + p, { ...opts, headers: { "content-type": "application/json", cookie, ...(opts.headers || {}) } });
  const c = r.headers.get("set-cookie");
  if (c) cookie = c.split(";")[0];
  return { status: r.status, body: await r.json().catch(() => null) };
}
function check(ok, what) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) { console.log("---- server log ----\n" + log.slice(-4000)); stop(1); }
}
function stop(code) {
  try { IS_WIN ? spawn("taskkill", ["/pid", String(server.pid), "/T", "/F"]) : server.kill("SIGTERM"); } catch {}
  setTimeout(() => { fs.rmSync(data, { recursive: true, force: true }); process.exit(code); }, 2000);
}

const t0 = Date.now();
for (;;) {
  try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) break; } catch {}
  if (server.exitCode !== null || Date.now() - t0 > 180000) check(false, "server starts");
  await new Promise((r) => setTimeout(r, 500));
}
check(true, `server starts (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
check((await call("/auth/setup-status")).body?.needs_setup === true, "fresh install asks for owner setup");
const pw = crypto.randomBytes(18).toString("base64url");  // throwaway, only for this temp folder
const setup = await call("/auth/setup-owner", { method: "POST", body: JSON.stringify({ email: "owner@example.com", password: pw }) });
check(setup.status === 201, "owner account created and signed in");
check((await call("/auth/setup-owner", { method: "POST", body: JSON.stringify({ email: "x@example.com", password: pw }) })).status === 403, "setup locked after first use");
const hw = (await call("/system/hardware")).body;
const m = hw?.this_machine;
check(!!m && m.cpu_threads > 0 && m.metrics?.ram_total_bytes > 0, `hardware detected: ${m?.cpu} · ${m?.cpu_threads} threads`);
console.log(`      GPU(s): ${(m?.gpus || []).map((g) => g.name).join(", ") || "none reported"} · acceleration: ${m?.acceleration?.description}`);
const st = (await call("/system/status")).body;
check(!!st?.ffmpeg, `bundled FFmpeg found: ${String(st?.ffmpeg).slice(0, 50)}`);
check(fs.existsSync(path.join(data, ".env")) && fs.existsSync(path.join(data, "coregrow.db")), "settings file and database created");
console.log("ALL PASSED");
stop(0);
