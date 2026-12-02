// Builds the download page for Hostinger web hosting (Business plan): deploy/hostinger/out/download/
//   node deploy/hostinger/make-download-site.mjs [--from <folder> ...] [--web-app-url https://app.coregrow.co.uk]
// Looks for installers in desktop/dist and in every --from folder (for example the GitHub Actions artifacts
// downloaded with `gh run download`), copies them under fixed names, and writes files.json with sizes and
// SHA-256 checksums. Upload the *contents* of out/download/ to public_html/download/ in hPanel → File Manager.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const args = process.argv.slice(2);
const all = (n) => args.flatMap((a, i) => (a === `--${n}` ? [args[i + 1]] : []));
const version = JSON.parse(fs.readFileSync(path.join(ROOT, "desktop", "package.json"), "utf8")).version;

const NAMES = { mac_arm64: "Coregrow-AI-Mac-AppleSilicon.dmg", mac_x64: "Coregrow-AI-Mac-Intel.dmg", win_x64: "Coregrow-AI-Windows-Setup.exe" };
function kind(file) {
  if (/\.exe$/i.test(file) && !/uninstall/i.test(file)) return "win_x64";
  if (/\.dmg$/i.test(file)) return /arm64/i.test(file) ? "mac_arm64" : /x64/i.test(file) ? "mac_x64" : null;
  return null;
}
function* walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/\.app$|unpacked/i.test(e.name)) yield* walk(p); } else yield p;
  }
}

const found = {};
for (const dir of [path.join(ROOT, "desktop", "dist"), ...all("from")]) {
  for (const f of walk(path.resolve(dir))) {
    const k = kind(path.basename(f));
    if (k && (!found[k] || fs.statSync(f).mtimeMs > fs.statSync(found[k]).mtimeMs)) found[k] = f;  // newest wins
  }
}

const out = path.join(HERE, "out", "download");
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const f of ["index.html", "logo-mark.svg"]) fs.copyFileSync(path.join(HERE, "download-site", f), path.join(out, f));

const files = {};
for (const [k, src] of Object.entries(found)) {
  const dest = path.join(out, NAMES[k]);
  fs.copyFileSync(src, dest);
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(dest)).digest("hex");
  files[k] = { name: NAMES[k], bytes: fs.statSync(dest).size, sha256 };
  console.log(`${NAMES[k].padEnd(36)} ← ${path.relative(ROOT, src)}`);
}
const webApp = all("web-app-url")[0] || "";
if (webApp && !/^https:\/\//.test(webApp)) throw new Error("--web-app-url must start with https://");
fs.writeFileSync(path.join(out, "files.json"), JSON.stringify({ version, built: new Date().toISOString(), web_app_url: webApp, files }, null, 2));
// Hostinger (LiteSpeed/Apache): download installers instead of displaying them, and never cache files.json
fs.writeFileSync(path.join(out, ".htaccess"),
  "Options -Indexes\n" +
  "<FilesMatch \"\\.(dmg|exe)$\">\n  ForceType application/octet-stream\n  Header set Content-Disposition attachment\n</FilesMatch>\n" +
  "<Files \"files.json\">\n  Header set Cache-Control \"no-store\"\n</Files>\n");

const missing = Object.keys(NAMES).filter((k) => !files[k]);
console.log(`\nDownload page ready: ${path.relative(ROOT, out)}/`);
if (missing.length) console.log(`Not included yet (shown as "Not available yet"): ${missing.map((k) => NAMES[k]).join(", ")}`);
