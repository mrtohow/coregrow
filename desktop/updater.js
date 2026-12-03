// In-app updates: checks GitHub Releases at start-up and every 6 hours, downloads the installer for
// this computer in the background, checks its SHA-256, then offers "Restart now" or installs on quit.
// Works for unsigned builds too (it swaps the app bundle itself instead of using Squirrel).
const { app, BrowserWindow, dialog, Notification } = require("electron");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const core = require("./update-core");

const EVERY = 6 * 60 * 60 * 1000;
let state = { status: "idle", info: null, file: null, error: null };
let settingsPath, logPath, timer, onQuitInstall = false;

function log(msg) {
  try { fs.appendFileSync(logPath, `${new Date().toISOString()} ${msg}\n`); } catch {}
}
function settings() {
  try { return { auto: true, ...JSON.parse(fs.readFileSync(settingsPath, "utf8")) }; } catch { return { auto: true }; }
}
function saveSettings(s) {
  try { fs.writeFileSync(settingsPath, JSON.stringify(s, null, 2)); } catch {}
}
const mainWin = () => BrowserWindow.getAllWindows().find((w) => w.isVisible()) || null;
const progress = (p) => { const w = mainWin(); if (w && !w.isDestroyed()) w.setProgressBar(p); };

function canInstallHere() {
  if (!app.isPackaged) return { ok: false, why: "Updates install only in the installed app." };
  if (process.platform === "darwin") {
    const a = core.macAppPath(process.execPath);
    if (!a) return { ok: false, why: "Coregrow AI is running from the disk image. Drag it to Applications first." };
    try { fs.accessSync(path.dirname(a), fs.constants.W_OK); fs.accessSync(a, fs.constants.W_OK); } catch {
      return { ok: false, why: `This Mac account can't change ${path.dirname(a)}.` };
    }
    return { ok: true, app: a };
  }
  if (process.platform === "win32") return { ok: true };
  return { ok: false, why: "Automatic updates are available on macOS and Windows." };
}

async function checkNow({ manual = false } = {}) {
  if (state.status === "checking" || state.status === "downloading") {
    if (manual) dialog.showMessageBox({ type: "info", message: "Already checking for updates…" });
    return;
  }
  if (state.status === "ready") { if (manual) offerRestart(); return; }
  state = { ...state, status: "checking", error: null };
  try {
    const info = await core.check(app.getVersion());
    if (!info) {
      state.status = "idle";
      log(`checked: up to date (${app.getVersion()})`);
      if (manual) dialog.showMessageBox({ type: "info", message: "You're up to date", detail: `Coregrow AI ${app.getVersion()} is the newest version.` });
      return;
    }
    log(`update available: ${info.version}`);
    if (manual) {
      const r = await dialog.showMessageBox({ type: "info", buttons: ["Download and install", "Later"], defaultId: 0, cancelId: 1,
        message: `Coregrow AI ${info.version} is available`, detail: `You have ${app.getVersion()}.${info.notes ? `\n\n${info.notes.slice(0, 800)}` : ""}` });
      if (r.response !== 0) { state.status = "idle"; return; }
    }
    state = { ...state, status: "downloading", info };
    const file = await core.download(info, path.join(app.getPath("userData"), "updates"), progress);
    progress(-1);
    state = { ...state, status: "ready", file };
    log(`downloaded and verified ${info.name}`);
    onQuitInstall = true;
    if (Notification.isSupported()) new Notification({ title: "Coregrow AI update ready", body: `Version ${info.version} installs when you restart the app.` }).show();
    offerRestart();
  } catch (e) {
    progress(-1);
    state = { ...state, status: "idle", error: String(e.message || e) };
    log(`update failed: ${state.error}`);
    if (manual) dialog.showMessageBox({ type: "warning", message: "Couldn't check for updates", detail: state.error });
  }
}

async function offerRestart() {
  const where = canInstallHere();
  const v = state.info.version;
  if (!where.ok) {
    const r = await dialog.showMessageBox({ type: "info", buttons: ["Show the installer", "Later"], defaultId: 0, cancelId: 1,
      message: `Coregrow AI ${v} is downloaded`, detail: `${where.why}\nOpen the installer and drag Coregrow AI to Applications to update.` });
    onQuitInstall = false;
    if (r.response === 0) require("electron").shell.showItemInFolder(state.file);
    return;
  }
  const r = await dialog.showMessageBox({ type: "info", buttons: ["Restart now", "Later"], defaultId: 0, cancelId: 1,
    message: `Coregrow AI ${v} is ready to install`,
    detail: "Restarting takes about a minute. Save your work first. If you choose Later, it installs the next time you quit." });
  if (r.response === 0) { install(true); app.quit(); }
}

/** Start the installer in the background; it waits for this app to quit, then replaces it. */
function install(reopen) {
  if (state.status !== "ready" || !state.file) return;
  const where = canInstallHere();
  if (!where.ok) return;
  onQuitInstall = false;
  const out = fs.openSync(logPath, "a");
  if (process.platform === "darwin") {
    const script = path.join(app.getPath("userData"), "updates", "install.sh");
    fs.writeFileSync(script, core.macInstallScript(), { mode: 0o755 });
    spawn("/bin/bash", [script, String(process.pid), state.file, where.app, reopen ? "1" : "0"], { detached: true, stdio: ["ignore", out, out] }).unref();
  } else if (process.platform === "win32") {
    const ps = `Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue; ` +
      `Start-Process -FilePath '${state.file.replace(/'/g, "''")}' -ArgumentList '/S' -Wait; ` +
      (reopen ? `Start-Process -FilePath '${process.execPath.replace(/'/g, "''")}'` : "");
    spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps], { detached: true, stdio: ["ignore", out, out], windowsHide: true }).unref();
  }
  log(`installing ${state.info.version} (reopen: ${reopen})`);
}

function init() {
  settingsPath = path.join(app.getPath("userData"), "updater.json");
  logPath = path.join(app.getPath("userData"), "logs", "update.log");
  if (!app.isPackaged) return;
  setTimeout(() => { if (settings().auto) checkNow(); }, 15000);
  timer = setInterval(() => { if (settings().auto) checkNow(); }, EVERY);
}

/** Called once the servers have stopped on quit: install a downloaded update the user put off. */
function onQuit() {
  if (onQuitInstall && state.status === "ready") install(false);
  if (timer) clearInterval(timer);
}

const menuItems = (rebuild) => [
  { label: state.status === "ready" ? `Restart to update to ${state.info.version}…` : state.status === "downloading" ? "Downloading update…" : "Check for Updates…",
    enabled: state.status !== "downloading" && state.status !== "checking", click: () => checkNow({ manual: true }).finally(rebuild) },
  { label: "Check for updates automatically", type: "checkbox", checked: settings().auto, click: (item) => { saveSettings({ ...settings(), auto: item.checked }); } },
];

module.exports = { init, checkNow, onQuit, menuItems };
