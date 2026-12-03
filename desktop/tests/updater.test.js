// node --test desktop/tests  — update logic, download + checksum, and the macOS swap script (on a copy, not /Applications)
const assert = require("node:assert/strict");
const { test } = require("node:test");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cg-upd-"));
const payload = crypto.randomBytes(300000);
const sum = crypto.createHash("sha256").update(payload).digest("hex");
let server, base;

test.before(async () => {
  server = http.createServer((req, res) => {
    const rel = { tag_name: "v1.4.0", body: "Notes", draft: false, prerelease: false, assets: [
      { name: "CoreGrow-1.4.0-x64.dmg", size: payload.length, browser_download_url: `${base}/x64.dmg` },
      { name: "CoreGrow-1.4.0-x64.dmg.sha256", browser_download_url: `${base}/x64.sha` },
      { name: "CoreGrow-1.4.0-arm64.dmg", browser_download_url: `${base}/arm.dmg` },  // no checksum: never offered
      { name: "CoreGrow-Setup-1.4.0.exe", browser_download_url: `${base}/w.exe` },
      { name: "CoreGrow-Setup-1.4.0.exe.sha256", browser_download_url: `${base}/bad.sha` },
    ] };
    if (req.url === "/latest") return res.end(JSON.stringify(rel));
    if (req.url === "/x64.dmg") { res.writeHead(302, { Location: "/blob" }); return res.end(); }
    if (req.url === "/blob") { res.setHeader("content-length", payload.length); return res.end(payload); }
    if (req.url === "/x64.sha") return res.end(`${sum}  CoreGrow-1.4.0-x64.dmg\n`);
    if (req.url === "/w.exe") return res.end(Buffer.from("not the right file"));
    if (req.url === "/bad.sha") return res.end(`${"0".repeat(64)}\n`);
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.COREGROW_UPDATE_FEED = `${base}/latest`;
});
test.after(() => server.close());

const core = () => { delete require.cache[require.resolve("../update-core")]; return require("../update-core"); };

test("version order and host allow-list", () => {
  const c = core();
  assert.ok(c.newer("1.2.10", "1.2.9") && c.newer("v2.0.0", "1.9.9") && !c.newer("1.0.0", "1.0.0") && !c.newer("1.0.0-beta", "1.0.0"));
  delete process.env.COREGROW_UPDATE_FEED;
  const real = core();
  assert.ok(real.allowed("https://github.com/mrtohow/coregrow/releases/download/v1/x.dmg"));
  assert.ok(!real.allowed("http://github.com/x") && !real.allowed("https://evil.example.com/x.dmg"));
  process.env.COREGROW_UPDATE_FEED = `${base}/latest`;
});

test("offers only a newer release that has this computer's installer and its checksum", async () => {
  const c = core();
  const info = await c.check("1.3.9", "darwin", "x64");
  assert.equal(info.version, "1.4.0");
  assert.equal(info.name, "CoreGrow-1.4.0-x64.dmg");
  assert.equal(await c.check("1.4.0", "darwin", "x64"), null);  // already current
  assert.equal(await c.check("1.0.0", "darwin", "arm64"), null);  // no checksum published for it
  assert.equal(await c.check("1.0.0", "linux", "x64"), null);
});

test("download follows redirects, verifies the SHA-256 and rejects a damaged file", async () => {
  const c = core();
  let last = 0;
  const f = await c.download(await c.check("1.0.0", "darwin", "x64"), path.join(tmp, "dl"), (p) => { last = p; });
  assert.ok(fs.readFileSync(f).equals(payload) && last === 1);
  const w = await c.check("1.0.0", "win32", "x64");
  await assert.rejects(c.download(w, path.join(tmp, "dl")), /damaged/);
  assert.ok(!fs.existsSync(path.join(tmp, "dl", w.name)));
});

test("app path detection", () => {
  const c = core();
  assert.equal(c.macAppPath("/Applications/CoreGrow.app/Contents/MacOS/CoreGrow"), "/Applications/CoreGrow.app");
  assert.equal(c.macAppPath("/Volumes/CoreGrow/CoreGrow.app/Contents/MacOS/CoreGrow"), null);
});

test("macOS swap script replaces an app bundle with the one in a disk image", { skip: process.platform !== "darwin" }, () => {
  const c = core();
  const src = path.join(tmp, "src", "CoreGrow.app", "Contents");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, "version.txt"), "new");
  const dmg = path.join(tmp, "new.dmg");
  execFileSync("hdiutil", ["create", "-quiet", "-srcfolder", path.join(tmp, "src"), "-volname", "CoreGrow", "-format", "UDZO", dmg]);
  const app = path.join(tmp, "Applications", "Coregrow AI.app");  // installed under the old name
  fs.mkdirSync(path.join(app, "Contents"), { recursive: true });
  fs.writeFileSync(path.join(app, "Contents", "version.txt"), "old");
  fs.writeFileSync(path.join(app, "Contents", "stale.txt"), "remove me");
  const script = path.join(tmp, "install.sh");
  fs.writeFileSync(script, c.macInstallScript(), { mode: 0o755 });
  const out = execFileSync("/bin/bash", [script, "999999", dmg, app, "0"]).toString();
  assert.match(out, /installed/);
  const renamed = path.join(tmp, "Applications", "CoreGrow.app");
  assert.equal(fs.readFileSync(path.join(renamed, "Contents", "version.txt"), "utf8"), "new");
  assert.ok(!fs.existsSync(app), "the old app is removed");
  assert.ok(!fs.existsSync(path.join(renamed, "Contents", "stale.txt")) && !fs.existsSync(dmg));
});

test("Windows install command waits, installs silently and reopens the newest program", () => {
  const c = core();
  const ps = c.winInstallCommand(42, "C:\\Users\\o'n\\CoreGrow-Setup-1.2.0.exe", "C:\\Apps\\Coregrow AI\\Coregrow AI.exe", true);
  assert.match(ps, /^Wait-Process -Id 42 /);
  assert.match(ps, /o''n/);  // quotes escaped
  assert.match(ps, /-ArgumentList '\/S' -Wait/);
  assert.match(ps, /Get-ChildItem -Path \$d -Filter \*\.exe/);
  assert.doesNotMatch(c.winInstallCommand(42, "a.exe", "b.exe", false), /Get-ChildItem/);
});
