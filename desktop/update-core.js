// Update logic without Electron, so it can be tested with plain Node.
// Releases are GitHub Releases of the public repo; each installer has a "<file>.sha256" next to it,
// which is checked before anything is installed.
const crypto = require("crypto");
const fs = require("fs");
const https = require("https");

const REPO = "mrtohow/coregrow";
const FEED = process.env.COREGROW_UPDATE_FEED || `https://api.github.com/repos/${REPO}/releases/latest`;
// downloads are only taken from GitHub (or the test feed's own host)
const ALLOWED_HOSTS = ["github.com", "api.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"];

/** "1.2.10" > "1.2.9"; a leading "v" and anything after "-" (pre-release) are ignored for ordering. */
function newer(a, b) {
  const p = (v) => String(v).replace(/^v/, "").split("-")[0].split(".").map((x) => parseInt(x, 10) || 0);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}

/** The installer for this computer in a release, and its checksum file. */
function pickAsset(release, platform, arch) {
  const assets = release.assets || [];
  const want = platform === "darwin" ? new RegExp(`-${arch}\\.dmg$`) : platform === "win32" ? /Setup.*\.exe$/ : null;
  if (!want) return null;
  const file = assets.find((a) => want.test(a.name));
  if (!file) return null;
  const sum = assets.find((a) => a.name === `${file.name}.sha256`);
  return sum ? { file, sum } : null;
}

function allowed(url) {
  try {
    const u = new URL(url);
    if (process.env.COREGROW_UPDATE_FEED) return u.host === new URL(process.env.COREGROW_UPDATE_FEED).host || ALLOWED_HOSTS.includes(u.hostname);
    return u.protocol === "https:" && ALLOWED_HOSTS.includes(u.hostname);
  } catch { return false; }
}

function get(url, { json = false, to = null, onProgress = null, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    if (!allowed(url)) return reject(new Error(`Refusing to download from ${url}`));
    const lib = url.startsWith("http:") ? require("http") : https;
    const req = lib.get(url, { headers: { "User-Agent": "CoreGrow-Updater", Accept: json ? "application/vnd.github+json" : "application/octet-stream" } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        return get(new URL(res.headers.location, url).toString(), { json, to, onProgress, redirects: redirects - 1 }).then(resolve, reject);
      }
      if (res.statusCode === 404 && json) { res.resume(); return resolve(null); }  // no release yet
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`Update server answered ${res.statusCode}`)); }
      const total = Number(res.headers["content-length"]) || 0;
      let got = 0;
      if (to) {
        const out = fs.createWriteStream(to);
        res.on("data", (c) => { got += c.length; if (onProgress && total) onProgress(got / total); });
        res.pipe(out);
        out.on("finish", () => out.close(() => resolve(to)));
        out.on("error", reject);
        res.on("error", reject);
      } else {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          try { resolve(json ? JSON.parse(body) : body); } catch (e) { reject(e); }
        });
      }
    });
    req.setTimeout(60000, () => req.destroy(new Error("The update server did not answer")));
    req.on("error", reject);
  });
}

/** {version, notes, url, sumUrl, name} when a newer version for this computer is published, else null. */
async function check(current, platform = process.platform, arch = process.arch) {
  const rel = await get(FEED, { json: true });
  if (!rel || rel.draft || rel.prerelease) return null;
  const version = String(rel.tag_name || "").replace(/^v/, "");
  if (!version || !newer(version, current)) return null;
  const a = pickAsset(rel, platform, arch);
  if (!a) return null;  // the installer for this computer isn't uploaded (yet)
  return { version, notes: String(rel.body || "").slice(0, 2000), name: a.file.name, url: a.file.browser_download_url, sumUrl: a.sum.browser_download_url, size: a.file.size };
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    fs.createReadStream(file).on("data", (c) => h.update(c)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
  });
}

/** Download the installer into `dir` and check it against its published SHA-256. Returns the file path. */
async function download(info, dir, onProgress) {
  fs.mkdirSync(dir, { recursive: true });
  const target = require("path").join(dir, info.name);
  const expected = String(await get(info.sumUrl)).trim().split(/\s+/)[0].toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error("The update's checksum file is not valid");
  if (fs.existsSync(target) && (await sha256(target)) === expected) return target;  // already downloaded
  const part = `${target}.part`;
  await get(info.url, { to: part, onProgress });
  const actual = await sha256(part);
  if (actual !== expected) { fs.rmSync(part, { force: true }); throw new Error("The downloaded update is damaged (checksum mismatch). Try again later."); }
  fs.renameSync(part, target);
  return target;
}

/** The .app bundle this process runs from (macOS), or null when it can't be replaced in place. */
function macAppPath(execPath) {
  const m = execPath.match(/^(.*?\.app)\/Contents\/MacOS\//);
  if (!m || m[1].startsWith("/Volumes/")) return null;  // running from the disk image itself
  return m[1];
}

/** Shell script that waits for the app to quit, swaps in the new version and (optionally) reopens it.
 *  The new bundle keeps its own name, so a renamed app ("Coregrow AI.app" → "CoreGrow.app") replaces the old one. */
function macInstallScript() {
  return `#!/bin/bash
# args: <pid of the running app> <downloaded .dmg> <path of the installed .app> <reopen: 1|0>
pid="$1"; dmg="$2"; app="$3"; reopen="$4"
for i in $(seq 1 600); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
M="$(mktemp -d)"
hdiutil attach -nobrowse -quiet -mountpoint "$M" "$dmg" || { echo "could not open the disk image"; exit 1; }
src="$(ls -d "$M"/*.app | head -1)"
dest="$(dirname "$app")/$(basename "$src")"
new="$dest.update-$$"
rm -rf "$new"
if ditto "$src" "$new"; then
  if rm -rf "$app" && rm -rf "$dest" && mv "$new" "$dest"; then echo "installed"; app="$dest"; else echo "could not replace the app"; fi
else
  echo "could not copy the new version"; rm -rf "$new"
fi
hdiutil detach -quiet "$M"
xattr -dr com.apple.quarantine "$app" 2>/dev/null
rm -f "$dmg"
[ "$reopen" = "1" ] && open "$app"
exit 0
`;
}

/** PowerShell for Windows: wait for the app to quit, run the Setup silently, then reopen the app. The program
 *  file may have a new name after a rename, so it reopens the newest .exe in the install folder. */
function winInstallCommand(pid, installer, exe, reopen) {
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  return `Wait-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; ` +
    `Start-Process -FilePath ${q(installer)} -ArgumentList '/S' -Wait; ` +
    (reopen ? `$d = Split-Path ${q(exe)}; ` +
      `$n = Get-ChildItem -Path $d -Filter *.exe | Where-Object { $_.Name -notlike 'Uninstall*' -and $_.Name -notlike 'elevate*' } | Sort-Object LastWriteTime -Descending | Select-Object -First 1; ` +
      `if ($n) { Start-Process -FilePath $n.FullName } else { Start-Process -FilePath ${q(exe)} }` : "");
}

module.exports = { REPO, FEED, newer, pickAsset, allowed, check, download, sha256, macAppPath, macInstallScript, winInstallCommand };
