// Publish a new version of the desktop app.
//
//   node scripts/release.mjs patch|minor|major|1.4.0 --notes "What's new, one line per change"
//
// 1. bumps desktop/package.json, commits "Release vX.Y.Z" and tags it
// 2. pushes the tag and creates the GitHub Release with your notes (no files yet, so no app offers it)
// 3. GitHub Actions builds macOS Intel, macOS Apple-chip and Windows, tests them and
//    attaches each installer with its .sha256 to the release. As each one lands, installed apps on that
//    kind of computer offer the update (they check at start-up and every 6 hours).
//
// Needs: a clean git tree on main, and the GitHub CLI (gh) signed in with push rights.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DESK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(DESK, "..");
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", ...opts }).trim();
const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : null; };

const bump = process.argv[2];
const notes = arg("notes");
if (!bump || !notes) {
  console.error('Usage: node scripts/release.mjs patch|minor|major|X.Y.Z --notes "What changed"');
  process.exit(2);
}
if (sh("git", ["status", "--porcelain"])) throw new Error("Commit or stash your changes first (the release must match what's pushed)");
if (sh("git", ["rev-parse", "--abbrev-ref", "HEAD"]) !== "main") throw new Error("Releases are made from main");

const pkgPath = path.join(DESK, "package.json");
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const [a, b, c] = pkg.version.split(".").map(Number);
const next = /^\d+\.\d+\.\d+$/.test(bump) ? bump
  : bump === "major" ? `${a + 1}.0.0` : bump === "minor" ? `${a}.${b + 1}.0` : bump === "patch" ? `${a}.${b}.${c + 1}` : null;
if (!next) throw new Error(`Unknown version: ${bump}`);
const tag = `v${next}`;
if (sh("git", ["tag", "--list", tag])) throw new Error(`${tag} already exists`);

pkg.version = next;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
const lock = path.join(DESK, "package-lock.json");
if (fs.existsSync(lock)) {
  const l = JSON.parse(fs.readFileSync(lock, "utf8"));
  l.version = next;
  if (l.packages?.[""]) l.packages[""].version = next;
  fs.writeFileSync(lock, JSON.stringify(l, null, 2) + "\n");
}
const author = ["-c", "user.name=mrtohow", "-c", "user.email=200998010+mrtohow@users.noreply.github.com"];
sh("git", ["add", pkgPath, ...(fs.existsSync(lock) ? [lock] : [])]);
sh("git", [...author, "commit", "-q", "-m", `Release ${tag}\n\n${notes}`]);
sh("git", [...author, "tag", "-a", tag, "-m", `Coregrow AI ${next}\n\n${notes}`]);
sh("git", ["push", "-q", "origin", "main"]);
sh("git", ["push", "-q", "origin", tag]);
// the build may create the release first when it attaches a file: then just set the title and notes
try { sh("gh", ["release", "create", tag, "--verify-tag", "--title", `Coregrow AI ${next}`, "--notes", notes]); }
catch { sh("gh", ["release", "edit", tag, "--title", `Coregrow AI ${next}`, "--notes", notes]); }
console.log(`Released ${tag}. GitHub Actions is building the installers now; follow it with: gh run watch`);
