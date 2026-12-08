// Electron main process for `kirinuki desktop`.
// Starts the Python server (unless one is already running) and shows the same
// web UI in a native window. Launched by bin/cli.js with RBL_PY / RBL_APP set.
"use strict";

const { app, BrowserWindow, dialog, nativeImage, screen, session, shell } = require("electron");
const { spawn } = require("child_process");
const http = require("http");
const net = require("net");
const path = require("path");
const fs = require("fs");
const os = require("os");

const APP_NAME = "Kirinuki";
const APP_DIR = process.env.RBL_APP || __dirname;
const STATE_DIR = path.join(os.homedir(), ".kirinuki");
const DEFAULT_VENV_PY = path.join(
  STATE_DIR, "venv",
  process.platform === "win32" ? "Scripts\\python.exe" : "bin/python"
);
const PY = process.env.RBL_PY || (fs.existsSync(DEFAULT_VENV_PY) ? DEFAULT_VENV_PY : "python3");
const HOST = process.env.HOST || "127.0.0.1";
const PORT = process.env.PORT || "7860";
const URL = `http://${HOST}:${PORT}`;
const ICON = path.join(
  APP_DIR, "static",
  process.platform === "win32" ? "app-icon.ico" : "logo.png"
);
// The server's output, kept for the error dialog and for bug reports.
const LOG_PATH = path.join(STATE_DIR, "desktop-server.log");
const LOG_TAIL_LINES = 15;
// Importing onnxruntime and rembg on a slow disk takes a while, but nothing
// close to this; past it something is wrong.
const STARTUP_TIMEOUT_MS = 3 * 60 * 1000;
const WINDOW_STATE = path.join(STATE_DIR, "window-state.json");
const DEFAULT_BOUNDS = { width: 1200, height: 820 };

app.setName(APP_NAME);

// A second launch used to open a second window on the first one's server, and
// closing the first then stopped the server under the second. Hand the launch
// to the running instance instead.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) { createWindow(); return; }
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(onReady);
}

//  Server process

let server = null;          // the child we spawned, while it runs
let logTail = [];           // last lines of its output
let dialogOpen = false;

function isUp() {
  return new Promise((res) => {
    const req = http.get(URL + "/health", (r) => { r.resume(); res(r.statusCode === 200); });
    req.on("error", () => res(false));
    req.setTimeout(1200, () => { req.destroy(); res(false); });
  });
}

// Something answers on the port but it is not our server.
function portInUse() {
  return new Promise((res) => {
    const s = net.connect({ host: HOST, port: Number(PORT) }, () => { s.destroy(); res(true); });
    s.on("error", () => res(false));
    s.setTimeout(1000, () => { s.destroy(); res(false); });
  });
}

function rememberOutput(text) {
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    logTail.push(line);
    if (logTail.length > LOG_TAIL_LINES) logTail.shift();
  }
}

function startServer() {
  logTail = [];
  let log = null;
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    log = fs.createWriteStream(LOG_PATH, { flags: "w" });
  } catch (e) { rememberOutput("Could not open " + LOG_PATH + ": " + e.message); }

  const child = spawn(PY, [path.join(APP_DIR, "server.py")], {
    // The server exits on its own if this process dies without stopping it.
    env: Object.assign({}, process.env, { HOST, PORT, RBL_PARENT_PID: String(process.pid) }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.expectedExit = false;
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => { if (log) log.write(chunk); rememberOutput(chunk); });
  }
  // A missing interpreter fails here, not with an exit code.
  child.on("error", (e) => {
    rememberOutput(`Could not run ${PY}: ${e.message}`);
    onServerGone(child);
  });
  child.on("exit", (code, signal) => {
    rememberOutput(`Server exited (${signal ? "signal " + signal : "code " + code}).`);
    if (log) log.end();
    onServerGone(child);
  });
  server = child;
}

function onServerGone(child) {
  if (server !== child) return;          // already handled, or an older child
  server = null;
  if (child.expectedExit || child.ready !== true) return;   // startup waits on its own
  const win = BrowserWindow.getAllWindows()[0];
  if (win) showServerError(win, "The background server stopped unexpectedly.");
}

function stopServer() {
  const child = server;
  if (!child) return;
  child.expectedExit = true;
  server = null;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill();
    }
  } catch (e) { /* already gone */ }
}

// Resolves "up", "exited" (our child died) or "timeout".
async function waitUp(child) {
  const t0 = Date.now();
  while (Date.now() - t0 < STARTUP_TIMEOUT_MS) {
    if (await isUp()) { if (child) child.ready = true; return "up"; }
    if (child && server !== child) return "exited";
    await new Promise((r) => setTimeout(r, 500));
  }
  return "timeout";
}

//  Windows

const page = (body, color) =>
  "data:text/html;charset=utf-8," + encodeURIComponent(
    "<body style='margin:0;background:#0f0f12;color:" + (color || "#9b9bab") + ";font-family:-apple-system,sans-serif;" +
    "display:flex;align-items:center;justify-content:center;height:100vh'>" +
    "<div style='text-align:center'>" + body + "</div></body>");

const SPLASH = page(
  "<div style='font-size:18px;color:#e7e7ee'>Kirinuki</div>" +
  "<div style='margin-top:8px;font-size:13px'>Starting the engine, one moment…</div>");

async function loadApp(win) {
  win.loadURL(SPLASH);
  let child = null;
  if (!(await isUp())) {
    if (await portInUse()) {
      showServerError(win,
        `Port ${PORT} is already used by another application.`,
        `Close that application, or start Kirinuki on another port, e.g.\n  PORT=8000 kirinuki desktop`);
      return;
    }
    if (!server) startServer();
    child = server;
  }
  const result = await waitUp(child);
  // Quitting or closing the window stops the server on purpose: not an error.
  if (win.isDestroyed() || (child && child.expectedExit)) return;
  if (result === "up") { win.loadURL(URL); return; }
  showServerError(win, result === "exited"
    ? "The server stopped while starting."
    : `The server did not answer within ${STARTUP_TIMEOUT_MS / 60000} minutes.`);
}

async function showServerError(win, message, detail) {
  if (dialogOpen || win.isDestroyed()) return;
  dialogOpen = true;
  win.loadURL(page(message, "#ff6b6b"));
  const tail = logTail.length ? "Last server output:\n" + logTail.join("\n") + "\n\n" : "";
  const body = detail || (tail + "Full log: " + LOG_PATH);
  try {
    while (true) {
      const { response } = await dialog.showMessageBox(win, {
        type: "error", title: APP_NAME, message, detail: body,
        buttons: ["Try again", "Open log", "Quit"], defaultId: 0, cancelId: 2, noLink: true,
      });
      if (response === 1) { shell.openPath(LOG_PATH); continue; }
      if (response === 2) { app.quit(); return; }
      break;
    }
  } finally {
    dialogOpen = false;
  }
  if (!win.isDestroyed()) loadApp(win);
}

//  Window size and position, kept between launches

function loadWindowState() {
  let st;
  try { st = JSON.parse(fs.readFileSync(WINDOW_STATE, "utf8")); } catch { return { ...DEFAULT_BOUNDS }; }
  const ok = (n) => Number.isFinite(n);
  if (!ok(st.width) || !ok(st.height)) return { ...DEFAULT_BOUNDS };
  const out = { width: Math.max(720, st.width), height: Math.max(520, st.height), maximized: !!st.maximized };
  // A monitor that was unplugged since would put the window off-screen;
  // keep the position only if it still lands on a display.
  if (ok(st.x) && ok(st.y)) {
    const visible = screen.getAllDisplays().some(({ workArea: a }) =>
      st.x < a.x + a.width - 100 && st.x + 100 > a.x && st.y >= a.y - 20 && st.y < a.y + a.height - 50);
    if (visible) { out.x = st.x; out.y = st.y; }
  }
  return out;
}

function saveWindowState(win) {
  try {
    // getNormalBounds: the size to restore to, even when closed maximized.
    const b = win.getNormalBounds();
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(WINDOW_STATE, JSON.stringify({ ...b, maximized: win.isMaximized() }));
  } catch (e) { /* losing the size is not worth an error */ }
}

function createWindow() {
  const st = loadWindowState();
  const win = new BrowserWindow({
    width: st.width, height: st.height, x: st.x, y: st.y,
    minWidth: 720, minHeight: 520,
    backgroundColor: "#0f0f12", title: APP_NAME, icon: ICON,
    webPreferences: { contextIsolation: true },
  });
  if (st.maximized) win.maximize();
  win.on("close", () => saveWindowState(win));
  win.on("page-title-updated", (e) => { e.preventDefault(); win.setTitle(APP_NAME); });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url === URL || url.startsWith(URL + "/")) return { action: "allow" };
    shell.openExternal(url);
    return { action: "deny" };
  });
  loadApp(win);
  return win;
}

//  Downloads

// Electron asks where to save every download. "Download all" without a ZIP,
// or a ZIP split into parts, would open one dialog per file; save straight
// to the Downloads folder instead, as a browser does.
function freePath(dir, filename) {
  const ext = path.extname(filename);
  const stem = path.basename(filename, ext);
  let candidate = path.join(dir, filename);
  for (let i = 1; fs.existsSync(candidate); i++) candidate = path.join(dir, `${stem} (${i})${ext}`);
  return candidate;
}

function saveDownloadsDirectly() {
  session.defaultSession.on("will-download", (_event, item) => {
    const target = freePath(app.getPath("downloads"), item.getFilename());
    item.setSavePath(target);
    item.once("done", (_e, state) => {
      if (state !== "completed") console.error(`Download of ${item.getFilename()} ${state}`);
    });
  });
}

//  App lifecycle

async function onReady() {
  if (process.platform === "darwin" && app.dock && !app.isPackaged) {
    try { app.dock.setIcon(nativeImage.createFromPath(ICON)); } catch (e) { /* cosmetic */ }
  }
  saveDownloadsDirectly();
  createWindow();
  // macOS keeps the app alive with no windows; reopening it from the Dock
  // must start the server again, which loadApp() does.
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
}

app.on("window-all-closed", () => { stopServer(); if (process.platform !== "darwin") app.quit(); });
app.on("before-quit", stopServer);
