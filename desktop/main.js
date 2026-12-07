// CoreGrow desktop app.
// Starts the bundled CoreGrow server (FastAPI + FFmpeg, the local processing agent that uses this
// computer's GPU) and the bundled web UI, shows them in a native window, and stops both on quit.
const { app, BrowserWindow, dialog, Menu, shell } = require("electron");
const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");
const updater = require("./updater");

const API_PORT = 47800;
const WEB_PORT = 47801;
const API = `http://127.0.0.1:${API_PORT}`;
const WEB = `http://127.0.0.1:${WEB_PORT}`;
const RES = app.isPackaged ? process.resourcesPath : path.join(__dirname, "build");
const IS_WIN = process.platform === "win32";

let dataDir, logsDir, splash, win;
const INTRO_MS = 2300, EXIT_MS = 520;  // splash.html: logo draw-on, then its exit animation
const children = [];
let quitting = false;

// The app was called "Coregrow AI" before it became "CoreGrow": keep using that data folder (projects,
// media, database, settings) so the rename never loses anything. Must be set before anything reads userData.
app.setPath("userData", path.join(app.getPath("appData"), "Coregrow AI"));

const primary = app.requestSingleInstanceLock();  // a second launch just focuses the running window
if (!primary) app.quit();
// Back / Forward through the pages visited in the app window
function goHistory(step) {
  const h = win && !win.isDestroyed() ? win.webContents.navigationHistory : null;
  if (!h) return;
  if (step < 0 && h.canGoBack()) h.goBack();
  else if (step > 0 && h.canGoForward()) h.goForward();
}
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer().once("error", () => resolve(false)).once("listening", () => s.close(() => resolve(true)));
    s.listen(port, "127.0.0.1");
  });
}

function waitFor(url, ms, child) {
  const until = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (child && child.exitCode !== null) return reject(new Error("exited during start-up"));
      http.get(url, (res) => { res.resume(); resolve(); }).on("error", () => {
        if (Date.now() > until) reject(new Error("did not start in time")); else setTimeout(tick, 400);
      });
    };
    tick();
  });
}

function start(name, cmd, args, env, opts = {}) {
  const log = fs.createWriteStream(path.join(logsDir, `${name}.log`), { flags: "a" });
  log.write(`\n---- ${new Date().toISOString()} starting ${name}\n`);
  const child = spawn(cmd, args, { env: { ...process.env, ...env }, cwd: opts.cwd, detached: !IS_WIN, windowsHide: true });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  child.on("exit", (code) => {
    log.write(`---- ${name} exited (${code})\n`);
    if (!quitting && win) {
      dialog.showErrorBox("CoreGrow stopped", `The ${name} process stopped unexpectedly (code ${code}).\nDetails: ${path.join(logsDir, name + ".log")}\nReopen the app to restart it.`);
    }
  });
  children.push(child);
  return child;
}

function signal(c, sig) {
  try {
    // the server's whole process group, so a running FFmpeg render stops too
    if (IS_WIN) spawn("taskkill", ["/pid", String(c.pid), "/T", "/F"]); else process.kill(-c.pid, sig);
  } catch { try { c.kill(sig); } catch {} }
}

/** Ask both servers to shut down cleanly, wait for them (max 5 s), then force-stop anything left. */
async function stopAll() {
  quitting = true;
  const alive = children.filter((c) => c.exitCode === null && c.signalCode === null);
  const exited = Promise.all(alive.map((c) => new Promise((r) => c.once("exit", r))));
  alive.forEach((c) => signal(c, "SIGTERM"));
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  // anything still in the servers' process groups (helpers, an FFmpeg render) goes too
  children.forEach((c) => signal(c, "SIGKILL"));
}

function menu() {
  const open = (p) => () => shell.openPath(p);
  const template = [
    ...(process.platform === "darwin" ? [{ label: app.name, submenu: [
      { role: "about" }, ...updater.menuItems(menu), { type: "separator" },
      { role: "services" }, { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, { role: "quit" },
    ] }] : []),
    { role: "fileMenu" }, { role: "editMenu" },
    { label: "Go", submenu: [
      { label: "Back", accelerator: "CmdOrCtrl+[", click: () => goHistory(-1) },
      { label: "Forward", accelerator: "CmdOrCtrl+]", click: () => goHistory(1) },
    ] },
    { label: "View", submenu: [{ role: "reload" }, { role: "forceReload" }, { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" }] },
    { role: "windowMenu" },
    { label: "CoreGrow", submenu: [
      { label: "Open data folder (media, database, renders)", click: open(dataDir) },
      { label: "Edit settings file (email, OpenAI key)…", click: () => {
        const f = path.join(dataDir, ".env");
        // Windows has no default app for ".env" files: use Notepad there
        if (IS_WIN) spawn("notepad.exe", [f], { detached: true, stdio: "ignore" }).unref(); else shell.openPath(f);
      } },
      { label: "Open logs", click: open(logsDir) },
      ...(process.platform === "darwin" ? [] : [{ type: "separator" }, ...updater.menuItems(menu)]),
      { label: "Open email outbox (dev mode emails)", click: () => { const o = path.join(dataDir, "work", "outbox"); fs.mkdirSync(o, { recursive: true }); shell.openPath(o); } },
      { type: "separator" },
      { label: "coregrow.co.uk", click: () => shell.openExternal("https://coregrow.co.uk") },
    ] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function fail(title, detail) {
  dialog.showErrorBox(title, detail);
  stopAll().finally(() => app.exit(1));
}

async function boot() {
  // ~/Library/Application Support/Coregrow AI (Windows: %APPDATA%\\Coregrow AI); override for testing
  dataDir = process.env.COREGROW_DATA_DIR || app.getPath("userData");
  logsDir = path.join(dataDir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  menu();

  splash = new BrowserWindow({ width: 460, height: 320, frame: false, resizable: false, show: true, backgroundColor: "#0b1220" });
  splash.loadFile(path.join(__dirname, "splash.html"));
  const introFrom = Date.now();

  for (const p of [API_PORT, WEB_PORT]) {
    if (!(await portFree(p))) return fail("CoreGrow cannot start", `Port ${p} on this computer is already in use (is CoreGrow already running?). Close the other program and try again.`);
  }

  const ffDir = path.join(RES, "ffmpeg");
  const exe = (n) => path.join(ffDir, IS_WIN ? `${n}.exe` : n);
  const serverBin = path.join(RES, "backend", "coregrow-server", IS_WIN ? "coregrow-server.exe" : "coregrow-server");
  const api = start("server", serverBin, [], {
    COREGROW_DATA_DIR: dataDir, COREGROW_API_PORT: String(API_PORT), COREGROW_WEB_ORIGIN: WEB, COREGROW_APP_VERSION: app.getVersion(),
    FFMPEG_PATH: exe("ffmpeg"), FFPROBE_PATH: exe("ffprobe"), PATH: `${ffDir}${path.delimiter}${process.env.PATH || ""}`,
  });
  const web = start("web", process.execPath, [path.join(RES, "web", "server.js")], {
    ELECTRON_RUN_AS_NODE: "1", NODE_ENV: "production", PORT: String(WEB_PORT), HOSTNAME: "127.0.0.1",
  }, { cwd: path.join(RES, "web") });

  try {
    await Promise.all([waitFor(`${API}/health`, 120000, api), waitFor(`${WEB}/login`, 60000, web)]);
  } catch (e) {
    return fail("CoreGrow could not start", `The ${String(e.message)}. See the logs in:\n${logsDir}`);
  }

  win = new BrowserWindow({
    width: 1480, height: 920, minWidth: 1024, minHeight: 640, show: false, backgroundColor: "#0b1220", title: "CoreGrow",
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: true },
  });
  const isApi = (u) => u.startsWith(API + "/");
  // downloads (renders, .cgproj backups) come from the local server: save them instead of navigating away
  win.webContents.setWindowOpenHandler(({ url }) => {
    // the version badge in the app's header: CoreGrow → Check for Updates…
    if (url.startsWith("coregrow://check-updates")) { updater.checkNow({ manual: true }).catch(() => {}); return { action: "deny" }; }
    if (isApi(url)) { win.webContents.downloadURL(url); return { action: "deny" }; }
    if (url === "about:blank") {
      // the editor opens a blank tab first, then points it at the signed download link
      return { action: "allow", overrideBrowserWindowOptions: { show: false } };
    }
    if (/^https?:/.test(url) && !url.startsWith(WEB)) shell.openExternal(url);
    return { action: "deny" };
  });
  app.on("browser-window-created", (_e, w) => {
    if (w === win || w === splash) return;
    w.webContents.on("will-navigate", (ev, legacyUrl) => { const url = ev.url || legacyUrl; ev.preventDefault(); if (isApi(url)) win.webContents.downloadURL(url); w.close(); });
    w.webContents.on("did-start-navigation", (ev, legacyUrl) => { const url = ev.url || legacyUrl; if (isApi(url)) { win.webContents.downloadURL(url); setTimeout(() => !w.isDestroyed() && w.close(), 50); } });
  });
  win.webContents.on("will-navigate", (ev, legacyUrl) => {
    const url = ev.url || legacyUrl; // Electron 25+: details on the event; the url argument is deprecated
    if (url.startsWith(WEB)) return;
    ev.preventDefault();
    if (isApi(url)) win.webContents.downloadURL(url); else if (/^https?:/.test(url)) shell.openExternal(url);
  });
  // let the logo intro finish drawing (about 2 s), play its exit (the mark shoots off along its arrow), then open
  win.once("ready-to-show", async () => {
    if (splash && !splash.isDestroyed()) {
      const wait = INTRO_MS - (Date.now() - introFrom);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      try { await splash.webContents.executeJavaScript("document.body.classList.add('out')"); } catch {}
      await new Promise((r) => setTimeout(r, EXIT_MS));
    }
    win.show();
    if (splash) { splash.destroy(); splash = null; }
    updater.init();
  });
  // trackpad swipe (macOS) and the mouse's back / forward buttons (Windows)
  win.on("swipe", (_e, dir) => { if (dir === "left") goHistory(-1); else if (dir === "right") goHistory(1); });
  win.on("app-command", (_e, cmd) => { if (cmd === "browser-backward") goHistory(-1); else if (cmd === "browser-forward") goHistory(1); });
  win.on("closed", () => { win = null; });
  // the editor has unsaved edits and blocks closing: ask, instead of silently staying open
  win.webContents.on("will-prevent-unload", (ev) => {
    const r = dialog.showMessageBoxSync(win, { type: "warning", buttons: ["Quit without saving", "Cancel"], defaultId: 1, cancelId: 1,
      message: "You have unsaved changes", detail: "Quit CoreGrow and lose the edits made since the last save? (Cancel, then ⌘S to save.)" });
    if (r === 0) ev.preventDefault();  // preventDefault here = ignore the page's guard and close
  });
  await win.loadURL(`${WEB}/`);
}

if (primary) app.whenReady().then(boot);
app.on("window-all-closed", () => app.quit());
let stopped = false, stopping = false;
/**
 * Quitting: close the editor window FIRST (it may ask about unsaved edits), and only once it has closed stop the
 * servers and exit. Before, the servers stopped first and an unsaved-edits guard then silently kept the window
 * open, leaving CoreGrow stuck half-quit until it was force-quit.
 */
app.on("before-quit", (e) => {
  if (stopped || !primary) return;
  e.preventDefault();
  if (stopping) return;
  if (win && !win.isDestroyed()) { win.close(); return; }  // "closed" → window-all-closed → quit again → shutdown
  shutdown();
});
function shutdown() {
  if (stopping) return;
  stopping = true;
  watchdog();
  stopAll().finally(() => { try { updater.onQuit(); } catch {} stopped = true; app.exit(0); });
}
/** Last resort: a tiny outside process ends CoreGrow if it is somehow still running 20 s after quitting started. */
function watchdog() {
  try {
    const pid = String(process.pid);
    const c = IS_WIN
      ? spawn("cmd", ["/c", `timeout /t 20 /nobreak >nul & taskkill /pid ${pid} /T /F`], { detached: true, stdio: "ignore", windowsHide: true })
      : spawn("/bin/sh", ["-c", `sleep 20; kill -0 ${pid} 2>/dev/null && kill -9 ${pid}`], { detached: true, stdio: "ignore" });
    c.unref();
  } catch {}
}
process.on("exit", () => { for (const c of children) if (c.exitCode === null) signal(c, "SIGKILL"); });
