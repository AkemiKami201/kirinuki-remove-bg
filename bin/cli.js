#!/usr/bin/env node
/*
 * kirinuki launcher.
 *
 * Subcommands:
 *   kirinuki web            Start the web server in the foreground (Ctrl+C to stop)
 *   kirinuki start          Start the server in the background
 *   kirinuki stop           Stop the background server
 *   kirinuki init           Set up the environment and download the default model
 *   kirinuki desktop        Open as a desktop app (Electron)
 *   kirinuki models ls               List models and which are downloaded
 *   kirinuki models pull --model X   Download a model
 *   kirinuki models rm   --model X   Delete a downloaded model
 *   kirinuki update         Update to the latest published version
 *   kirinuki uninstall      Remove the environment, models and shortcut
 *   kirinuki help           Show this help
 *
 * Needs Python 3.11+ already installed (Node cannot install Python for you).
 */
"use strict";

const { spawnSync, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const net = require("net");
const crypto = require("crypto");

const APP_DIR = path.join(__dirname, "..");
const HOME = process.env.RBL_HOME || path.join(os.homedir(), ".kirinuki");
const VENV_DIR = path.join(HOME, "venv");
const IS_WIN = process.platform === "win32";
const VENV_PY = IS_WIN ? path.join(VENV_DIR, "Scripts", "python.exe") : path.join(VENV_DIR, "bin", "python");
const PID_FILE = path.join(HOME, "server.pid");
const LOG_FILE = path.join(HOME, "server.log");
// Hash of the requirements.txt the venv was last installed from.
const REQ_STAMP = path.join(HOME, "requirements.sha256");
// Last answer from npm about the newest version, so a launch does not wait on
// the network every time.
const UPDATE_CHECK = path.join(HOME, "update-check.json");
const UPDATE_CHECK_MS = 24 * 60 * 60 * 1000;
const PORT = process.env.PORT || "7860";
const HOST = process.env.HOST || "127.0.0.1";
const URL = `http://${HOST}:${PORT}`;
const APP_NAME = "Kirinuki";   // matches the UI and electron/main.js
// Tested major of Electron. "latest" let a new major with breaking changes
// reach users without any change on our side; move this deliberately.
// Electron 44+ needs macOS 13 or later and has no 32-bit Windows build.
const ELECTRON_MAJOR = 45;
const ELECTRON_VERSION = `^${ELECTRON_MAJOR}`;

if (!/^\d+$/.test(PORT) || Number(PORT) < 1 || Number(PORT) > 65535) {
  process.stderr.write(`PORT must be a number from 1 to 65535 (got "${PORT}").\n`);
  process.exit(1);
}

function log(m) { process.stdout.write(">> " + m + "\n"); }
function err(m) { process.stderr.write(m + "\n"); }
function run(cmd, args, opts) {
  const needsShell = IS_WIN && /\.(cmd|bat)$/i.test(cmd);
  return spawnSync(cmd, args, Object.assign({ stdio: "inherit", shell: needsShell }, opts || {}));
}

let _npmCli;
function npmCli() {
  if (_npmCli !== undefined) return _npmCli;
  const dir = path.dirname(process.execPath);
  const candidates = IS_WIN
    ? [path.join(dir, "node_modules", "npm", "bin", "npm-cli.js")]
    : [
        path.join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
        path.join(dir, "..", "share", "npm", "bin", "npm-cli.js"),
      ];
  _npmCli = candidates.find((p) => fs.existsSync(p)) || null;
  return _npmCli;
}

function npm(args, opts) {
  const cli = npmCli();
  if (cli) return spawnSync(process.execPath, [cli, ...args], Object.assign({ stdio: "inherit" }, opts || {}));
  return run(IS_WIN ? "npm.cmd" : "npm", args, opts);
}

function findPython() {
  const CHECK = "import sys; sys.exit(0 if sys.version_info[:2] >= (3, 11) else 1)";
  const candidates = IS_WIN
    ? [["py", ["-3"]], ["python", []], ["python3", []]]
    : [["python3", []], ["python", []]];
  for (const [cmd, pre] of candidates) {
    const r = spawnSync(cmd, [...pre, "-c", CHECK]);
    if (r.status === 0) return { cmd, pre };
  }
  return null;
}
function venvHealthy() {
  return fs.existsSync(VENV_PY) && spawnSync(VENV_PY, ["-c", "import sys"]).status === 0;
}
function requirementsHash() {
  return crypto.createHash("sha256")
    .update(fs.readFileSync(path.join(APP_DIR, "requirements.txt")))
    .digest("hex");
}
function readStamp() { try { return fs.readFileSync(REQ_STAMP, "utf8").trim(); } catch { return null; } }

// Installs from requirements.txt whenever it differs from the one the venv
// was built from. Checking a fixed list of imports missed any dependency an
// update added, and importing onnxruntime and rembg cost seconds per launch.
function ensureSetup() {
  const want = requirementsHash();
  const have = readStamp();
  if (have === want && venvHealthy()) return;

  fs.mkdirSync(HOME, { recursive: true });
  if (!venvHealthy()) {
    const py = findPython();
    if (!py) {
      err("\nkirinuki needs Python 3.11 or newer.\n" +
          "Install it from https://www.python.org/downloads/ (or `brew install python`) and try again.\n" +
          (IS_WIN ? "On Windows, tick \"Add python.exe to PATH\" in the installer.\n" : ""));
      process.exit(1);
    }
    log("Creating Python environment (first run)...");
    if (run(py.cmd, [...py.pre, "-m", "venv", VENV_DIR]).status !== 0) { err("Failed to create the virtualenv."); process.exit(1); }
  }
  log(have ? "Updating dependencies (requirements changed)..." : "Installing dependencies (first run can take 2-5 min)...");
  run(VENV_PY, ["-m", "pip", "install", "--upgrade", "pip"]);
  if (run(VENV_PY, ["-m", "pip", "install", "-r", path.join(APP_DIR, "requirements.txt")]).status !== 0) {
    err("Failed to install dependencies."); process.exit(1);
  }
  try { fs.writeFileSync(REQ_STAMP, want + "\n"); } catch (e) { err("Could not record the installed requirements: " + e.message); }
}
function serverEnv() {
  return Object.assign({}, process.env, { HOST, PORT });
}
function openBrowser(url) {
  const cmd = IS_WIN ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = IS_WIN ? ["/c", "start", "", url] : [url];
  try { spawn(cmd, args, { stdio: "ignore", detached: true }).unref(); } catch (e) { /* ignore */ }
}
function isUp() {
  return new Promise((res) => {
    const req = http.get(URL + "/health", (r) => { r.resume(); res(r.statusCode === 200); });
    req.on("error", () => res(false));
    req.setTimeout(1500, () => { req.destroy(); res(false); });
  });
}
// The parsed /health answer, or null when nothing (or something else) answers.
function health() {
  return new Promise((res) => {
    const req = http.get(URL + "/health", (r) => {
      let body = "";
      r.setEncoding("utf8");
      r.on("data", (c) => { body += c; });
      r.on("end", () => {
        if (r.statusCode !== 200) return res(null);
        try { res(JSON.parse(body)); } catch { res(null); }
      });
    });
    req.on("error", () => res(null));
    req.setTimeout(1500, () => { req.destroy(); res(null); });
  });
}
// Stops early when stopIf() says the server process is gone.
async function waitUp(timeoutMs, stopIf) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeoutMs || 120000)) {
    if (await isUp()) return true;
    if (stopIf && stopIf()) return false;
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}
function logTailFrom(offset, lines) {
  try {
    const text = fs.readFileSync(LOG_FILE, "utf8").slice(offset);
    return text.split(/\r?\n/).filter(Boolean).slice(-lines).join("\n");
  } catch { return ""; }
}
function portInUse() {
  return new Promise((res) => {
    const s = net.connect({ host: HOST, port: Number(PORT) }, () => { s.destroy(); res(true); });
    s.on("error", () => res(false));
    s.setTimeout(1000, () => { s.destroy(); res(false); });
  });
}

// --- auto-update ---------------------------------------------------------
function currentVersion() { try { return require(path.join(APP_DIR, "package.json")).version; } catch { return null; } }
function semverGt(a, b) {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) > (pb[i] || 0)) return true; if ((pa[i] || 0) < (pb[i] || 0)) return false; }
  return false;
}

function autoUpdateIfNewer() {
  if (process.env.RBL_NO_UPDATE) return;
  const cur = currentVersion(); if (!cur) return;
  const latest = latestVersionCached();
  if (!latest || !semverGt(latest, cur)) return;
  if (!process.env.RBL_AUTO_UPDATE) {
    log(`A newer version is available (v${cur} -> v${latest}). Run \`kirinuki update\` to install it.`);
    return;
  }
  log(`Updating ${cur} -> ${latest} (applies on the next launch)...`);
  npm(["install", "-g", "kirinuki@latest"]);
}
// Asks npm at most once a day; offline, that used to add up to 7 s to every
// launch. `kirinuki update` always asks.
function latestVersionCached() {
  try {
    const c = JSON.parse(fs.readFileSync(UPDATE_CHECK, "utf8"));
    if (Date.now() - c.checkedAt < UPDATE_CHECK_MS) return c.latest || null;
  } catch { /* no cache yet */ }
  const latest = npmLatest();
  try {
    fs.mkdirSync(HOME, { recursive: true });
    fs.writeFileSync(UPDATE_CHECK, JSON.stringify({ checkedAt: Date.now(), latest }));
  } catch { /* the check simply runs again next time */ }
  return latest;
}
function readPid() { try { return parseInt(fs.readFileSync(PID_FILE, "utf8").trim(), 10) || 0; } catch { return 0; } }
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
function removePidFile() { try { fs.unlinkSync(PID_FILE); } catch {} }
// After a reboot the pid in the file can belong to an unrelated program, so
// a pid is only ours when the server on our port reports it.
function healthOwnsPid(h, pid) { return !!h && (h.pid === pid || h.ppid === pid); }

// ---- commands ----
async function cmdWeb() {
  if (await isUp()) { log(`Already running — open ${URL}`); openBrowser(URL); return; }
  if (await portInUse()) { err(`Port ${PORT} is already in use by another app. Open ${URL} if that is this app, or start on another port, e.g.  PORT=8000 kirinuki web`); process.exit(1); }
  ensureSetup();
  autoUpdateIfNewer();
  log(`Starting server on ${URL}`);
  log("(Ctrl+C to stop)");
  const child = spawn(VENV_PY, [path.join(APP_DIR, "server.py")], { stdio: "inherit", env: serverEnv() });
  let exited = false;
  try { fs.writeFileSync(PID_FILE, String(child.pid)); } catch {}
  child.on("exit", (code) => { exited = true; removePidFile(); process.exit(code || 0); });
  // Open the browser once the server answers, not after a fixed delay that
  // a slow first start overran, leaving a connection-refused page.
  waitUp(180000, () => exited).then((ok) => { if (ok) openBrowser(URL); });
  process.on("SIGINT", () => child.kill("SIGINT"));
  process.on("SIGTERM", () => child.kill("SIGTERM"));
}
async function cmdStart() {
  if (await isUp()) { log(`Already running — open ${URL}`); openBrowser(URL); return; }
  if (await portInUse()) { err(`Port ${PORT} is in use by another app. Use a different PORT, e.g.  PORT=8000 kirinuki start`); process.exit(1); }
  ensureSetup();
  log("Starting server in the background...");
  fs.mkdirSync(HOME, { recursive: true });
  const logStart = fs.existsSync(LOG_FILE) ? fs.statSync(LOG_FILE).size : 0;
  const out = fs.openSync(LOG_FILE, "a");
  const child = spawn(VENV_PY, [path.join(APP_DIR, "server.py")], { stdio: ["ignore", out, out], env: serverEnv(), detached: true });
  let exited = null;
  child.on("exit", (code, signal) => { exited = signal ? `signal ${signal}` : `code ${code}`; });
  fs.writeFileSync(PID_FILE, String(child.pid));
  const ok = await waitUp(120000, () => exited);
  if (exited) {
    // It died while starting: say so now, with the reason, instead of
    // waiting out the timeout and calling it "still warming up".
    removePidFile();
    err(`The server stopped while starting (${exited}). Last lines of ${LOG_FILE}:`);
    err(logTailFrom(logStart, 15) || "  (no output)");
    process.exit(1);
  }
  child.unref();
  if (ok) { log(`Running on ${URL} (pid ${child.pid})`); log(`Logs: ${LOG_FILE} — stop with: kirinuki stop`); openBrowser(URL); }
  else { log(`Started (pid ${child.pid}) but it has not answered yet. Logs: ${LOG_FILE}`); }
  process.exit(0);
}
async function cmdStop(rest) {
  const force = (rest || []).includes("--force");
  const pid = readPid();
  if (!pid || !pidAlive(pid)) {
    log("No background server is running.");
    removePidFile();
    return;
  }
  const h = await health();
  if (!healthOwnsPid(h, pid) && !force) {
    if (h) {
      // Our server answers under another pid: the file is left over and the
      // pid now belongs to some other program. Never signal it.
      removePidFile();
      err(`The pid file pointed at ${pid}, which is not the Kirinuki server on ${URL}; it was left alone and the stale file removed.`);
      err("That server was started another way (kirinuki web or the desktop app); stop it from there.");
    } else {
      err(`pid ${pid} is running, but no Kirinuki server answers on ${URL} to confirm it is ours.`);
      err("After a restart that pid can belong to another program, so it was left alone.");
      err("If you are sure it is the Kirinuki server, run:  kirinuki stop --force");
    }
    process.exitCode = 1;
    return;
  }
  try {
    // Windows has no SIGTERM, and the Python process can hold several GB, so
    // end the whole tree rather than leaving it orphaned.
    if (IS_WIN) spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(pid, "SIGTERM");
  } catch (e) { err("Could not stop: " + e.message); process.exitCode = 1; return; }

  // Only forget the pid once the process is really gone.
  const deadline = Date.now() + 10000;
  while (pidAlive(pid) && Date.now() < deadline) await new Promise(r => setTimeout(r, 200));
  if (pidAlive(pid) && !IS_WIN) {
    log("The server did not exit within 10 s; killing it.");
    try { process.kill(pid, "SIGKILL"); } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  if (pidAlive(pid)) { err(`Could not stop pid ${pid}.`); process.exitCode = 1; return; }
  removePidFile();
  log(`Stopped server (pid ${pid}).`);
}
function cmdInit() {
  ensureSetup();
  log("Downloading the default model...");
  const r = run(VENV_PY, [path.join(APP_DIR, "server.py"), "models", "pull"]);
  if (r.status !== 0) {
    err("Could not download the default model. Check the connection and run `kirinuki init` again.");
    process.exit(r.status || 1);
  }
  log("Ready. Start it with: kirinuki start   (or kirinuki web)");
}
function cmdModels(rest) {
  ensureSetup();
  const r = run(VENV_PY, [path.join(APP_DIR, "server.py"), "models", ...rest]);
  // A null status means it was killed by a signal: that is not success.
  process.exit(r.status === null ? 1 : r.status);
}
function startMenuDir() {
  return path.join(process.env.APPDATA || os.homedir(), "Microsoft", "Windows", "Start Menu", "Programs");
}
function desktopInstalled() {
  if (process.platform === "darwin")
    return ["/Applications", path.join(os.homedir(), "Applications")]
      .some((b) => fs.existsSync(path.join(b, APP_NAME + ".app")));
  if (process.platform === "linux")
    return fs.existsSync(path.join(os.homedir(), ".local", "share", "applications", "kirinuki.desktop"));
  if (process.platform === "win32")
    return fs.existsSync(path.join(startMenuDir(), APP_NAME + ".lnk"));
  return false;
}

function npmLatest() {
  try {
    const r = npm(["view", "kirinuki", "version"], { stdio: "pipe", encoding: "utf8", timeout: 8000 });
    return r.status === 0 ? (r.stdout || "").trim() : null;
  } catch { return null; }
}

function cmdUpdate() {
  const before = currentVersion();
  log("Checking npm for updates...");
  const latest = npmLatest();
  if (latest && before && !semverGt(latest, before)) {
    log(`Already on the latest version (v${before}). Nothing to update.`);
    return;
  }
  log(`Updating v${before || "?"} -> v${latest || "latest"} ...`);
  const r = npm(["install", "-g", "kirinuki@latest"]);
  if (r.status !== 0) { err("Update failed. If you run it with npx, just use `npx -y kirinuki@latest`."); return; }
  // Not currentVersion(): require() cached package.json before the update, so
  // it would report the version we just replaced.
  log(`Updated to v${latest || "latest"}. It takes effect on the next launch.`);

  if (desktopInstalled()) {
    log("Refreshing the installed desktop app...");
    const ri = run(IS_WIN ? "kirinuki.cmd" : "kirinuki", ["desktop", "install"]);
    if (ri.status !== 0) log("Could not refresh automatically — run `kirinuki desktop install` to update the app.");
  }
}
function pkgVersion() { try { return require(path.join(APP_DIR, "package.json")).version || "0.0.0"; } catch { return "0.0.0"; } }

function electronExecutable(desktopDir) {
  const pkgDir = path.join(desktopDir, "node_modules", "electron");
  if (!fs.existsSync(pkgDir)) return null;
  try {
    const rel = fs.readFileSync(path.join(pkgDir, "path.txt"), "utf8").trim();
    if (rel) {
      const exe = path.join(pkgDir, "dist", rel);
      if (fs.existsSync(exe)) return exe;
    }
  } catch (e) { }
  const fallback = path.join(pkgDir, "dist", IS_WIN ? "electron.exe" : "electron");
  return fs.existsSync(fallback) ? fallback : null;
}


function fetchElectronBinary(desktopDir) {
  const installer = path.join(desktopDir, "node_modules", "electron", "install.js");
  if (!fs.existsSync(installer)) return false;
  log("Downloading the Electron binary (~100 MB)...");
  const r = run(process.execPath, [installer], { cwd: path.dirname(installer) });
  return r.status === 0;
}

function installedElectronMajor(desktopDir) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(desktopDir, "node_modules", "electron", "package.json"), "utf8")).version;
    return parseInt(String(v).split(".")[0], 10) || null;
  } catch { return null; }
}

function ensureElectron() {
  const desktopDir = path.join(HOME, "desktop");
  const pkgDir = path.join(desktopDir, "node_modules", "electron");
  // An install from an older release keeps its Electron forever otherwise:
  // npm is only run when the package is missing.
  const have = installedElectronMajor(desktopDir);
  if (have !== null && have < ELECTRON_MAJOR) {
    log(`Upgrading the desktop runtime from Electron ${have} to ${ELECTRON_MAJOR}...`);
    try { fs.rmSync(pkgDir, { recursive: true, force: true }); } catch (e) { err("Could not remove the old Electron: " + e.message); }
  }
  let electronBin = electronExecutable(desktopDir);
  if (electronBin) return { desktopDir, electronBin };

  let npmResult = { status: 0 };
  if (!fs.existsSync(pkgDir)) {
    log("Installing the desktop runtime (Electron) the first time...");
    fs.mkdirSync(desktopDir, { recursive: true });
    if (!fs.existsSync(path.join(desktopDir, "package.json"))) {
      fs.writeFileSync(path.join(desktopDir, "package.json"), JSON.stringify({ name: "rbl-desktop", private: true }, null, 2));
    }
    npmResult = npm(["install", `electron@${ELECTRON_VERSION}`], { cwd: desktopDir });
    electronBin = electronExecutable(desktopDir);
    if (electronBin) return { desktopDir, electronBin };
  }

  if (npmResult.status === 0 && fetchElectronBinary(desktopDir)) {
    electronBin = electronExecutable(desktopDir);
    if (electronBin) return { desktopDir, electronBin };
  }

  err("\nCould not set up Electron in " + desktopDir + ".");
  if (npmResult.error) err("  " + npmResult.error.message);
  err("\nElectron is fetched in two steps: the npm package, then a ~100 MB");
  err("binary. The package is here but the binary is missing, which usually");
  err("means the download was interrupted. npm reports \"up to date\" from");
  err("then on and will not retry it, so remove the package and start again:");
  err("  rmdir /s /q \"" + pkgDir + "\"     (Windows)");
  err("  rm -rf \"" + pkgDir + "\"          (macOS/Linux)");
  err("\nBehind a proxy, set it first:");
  err("  npm config set proxy http://your-proxy:port");
  err("\nThe web interface does not need any of this:");
  err("  kirinuki web\n");
  process.exit(1);
}

function patchPlistName(plist) {
  if (!fs.existsSync(plist)) return;
  spawnSync("plutil", ["-replace", "CFBundleName", "-string", APP_NAME, plist]);
  spawnSync("plutil", ["-replace", "CFBundleDisplayName", "-string", APP_NAME, plist]);
}

function cmdDesktop(rest) {
  const sub = (rest[0] || "").toLowerCase();
  if (sub === "install") return cmdDesktopInstall();
  if (sub === "uninstall") return cmdDesktopUninstall();

  ensureSetup();
  autoUpdateIfNewer();
  const { desktopDir, electronBin } = ensureElectron();
  if (process.platform === "darwin") {
    const appBundle = path.join(desktopDir, "node_modules", "electron", "dist", "Electron.app");
    patchPlistName(path.join(appBundle, "Contents", "Info.plist"));
    try { fs.utimesSync(appBundle, new Date(), new Date()); } catch {}
  }
  log("Opening desktop app...");

  const nodePath = [path.join(desktopDir, "node_modules"), process.env.NODE_PATH]
    .filter(Boolean).join(path.delimiter);
  const childEnv = Object.assign({}, process.env, { RBL_PY: VENV_PY, RBL_APP: APP_DIR, HOST, PORT, NODE_PATH: nodePath });
  delete childEnv.ELECTRON_RUN_AS_NODE;
  delete childEnv.ELECTRON_NO_ATTACH_CONSOLE;
  const child = spawn(electronBin, [path.join(APP_DIR, "electron", "main.js")], {
    stdio: "inherit",
    env: childEnv,
  });
  child.on("exit", (code) => process.exit(code || 0));
}

function appInstallDir() {
  let dir = "/Applications";
  try { fs.accessSync(dir, fs.constants.W_OK); } catch { dir = path.join(os.homedir(), "Applications"); fs.mkdirSync(dir, { recursive: true }); }
  return dir;
}

function cmdDesktopInstall() {
  if (process.platform === "darwin") return installMac();
  if (process.platform === "linux") return installLinux();
  if (process.platform === "win32") return installWindows();
  err("Unsupported platform for install. Use `kirinuki desktop`."); process.exit(1);
}

function installMac() {
  ensureSetup();
  const { desktopDir } = ensureElectron();
  const srcApp = path.join(desktopDir, "node_modules", "electron", "dist", "Electron.app");
  if (!fs.existsSync(srcApp)) { err("Electron runtime not found."); process.exit(1); }

  const destApp = path.join(appInstallDir(), APP_NAME + ".app");
  log(`Building ${path.basename(destApp)} ...`);
  run("rm", ["-rf", destApp]);
  if (run("cp", ["-R", srcApp, destApp]).status !== 0) { err("Copy failed."); process.exit(1); }

  // Inject our app into the bundle (Electron loads Contents/Resources/app).
  const resApp = path.join(destApp, "Contents", "Resources", "app");
  fs.mkdirSync(resApp, { recursive: true });
  run("cp", [path.join(APP_DIR, "electron", "main.js"), path.join(resApp, "main.js")]);
  run("cp", [path.join(APP_DIR, "server.py"), path.join(resApp, "server.py")]);
  run("cp", [path.join(APP_DIR, "requirements.txt"), path.join(resApp, "requirements.txt")]);
  run("cp", ["-R", path.join(APP_DIR, "static"), path.join(resApp, "static")]);
  fs.writeFileSync(path.join(resApp, "package.json"), JSON.stringify(
    { name: "kirinuki", productName: APP_NAME, version: pkgVersion(), main: "main.js" }, null, 2));

  // Icon + name.
  const icns = path.join(APP_DIR, "static", "app-icon.icns");
  if (fs.existsSync(icns)) run("cp", [icns, path.join(destApp, "Contents", "Resources", "electron.icns")]);
  const plist = path.join(destApp, "Contents", "Info.plist");
  patchPlistName(plist);
  spawnSync("plutil", ["-replace", "CFBundleIdentifier", "-string", "app.removebackground.local", plist]);

  try { fs.utimesSync(destApp, new Date(), new Date()); } catch {}
  spawnSync("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister", ["-f", destApp]);

  log(`Installed: ${destApp}`);
  log("Opening it now. You'll also find it in Launchpad / Applications.");
  run("open", [destApp]);
}

function installLinux() {
  ensureSetup();
  ensureElectron();   // so the launcher works when clicked
  const appsDir = path.join(os.homedir(), ".local", "share", "applications");
  fs.mkdirSync(appsDir, { recursive: true });
  const icon = path.join(APP_DIR, "static", "logo.png");
  if (!fs.existsSync(icon)) log("Icon file missing (" + icon + "); the launcher will have no icon.");
  const exec = `"${writeLinuxLauncher()}"`;
  const entry = [
    "[Desktop Entry]", "Type=Application", `Name=${APP_NAME}`,
    "Comment=Remove image backgrounds locally", `Exec=${exec}`, `Icon=${icon}`,
    "Terminal=false", "Categories=Graphics;Utility;", "",
  ].join("\n");
  const f = path.join(appsDir, "kirinuki.desktop");
  fs.writeFileSync(f, entry);
  try { fs.chmodSync(f, 0o755); } catch {}
  spawnSync("update-desktop-database", [appsDir]);
  log("Installed launcher: " + f);
  log(`Look for '${APP_NAME}' in your application menu.`);
}

// The menu entry runs this script instead of a fixed node path: with nvm (or
// any versioned Node install) both node and the global kirinuki package move
// when Node is upgraded, which left the old launcher pointing at nothing.
const LINUX_LAUNCHER = path.join(HOME, "kirinuki-desktop.sh");
function writeLinuxLauncher() {
  const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
  const script = [
    "#!/bin/sh",
    "# Written by `kirinuki desktop install`; rewritten on each install.",
    `NODE=${q(process.execPath)}`,
    `CLI=${q(path.join(APP_DIR, "bin", "cli.js"))}`,
    'if [ -x "$NODE" ] && [ -f "$CLI" ]; then exec "$NODE" "$CLI" desktop "$@"; fi',
    "# The recorded paths are gone, most likely after a Node upgrade.",
    'for c in $(ls -d "$HOME"/.nvm/versions/node/*/lib/node_modules/kirinuki/bin/cli.js 2>/dev/null | sort -V -r); do',
    '  root=$(dirname "$(dirname "$(dirname "$(dirname "$(dirname "$c")")")")")',
    '  if [ -x "$root/bin/node" ]; then exec "$root/bin/node" "$c" desktop "$@"; fi',
    "done",
    'if command -v kirinuki >/dev/null 2>&1; then exec kirinuki desktop "$@"; fi',
    'msg="Kirinuki could not find Node.js or the kirinuki package. Reinstall it, then run: kirinuki desktop install"',
    'command -v notify-send >/dev/null 2>&1 && notify-send "Kirinuki" "$msg"',
    'echo "$msg" >&2',
    "exit 1",
    "",
  ].join("\n");
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(LINUX_LAUNCHER, script);
  fs.chmodSync(LINUX_LAUNCHER, 0o755);
  return LINUX_LAUNCHER;
}

function installWindows() {
  ensureSetup();
  ensureElectron();
  const ico = path.join(APP_DIR, "static", "app-icon.ico");
  const cli = path.join(APP_DIR, "bin", "cli.js");
  const programs = path.join(process.env.APPDATA || os.homedir(), "Microsoft", "Windows", "Start Menu", "Programs");
  try { fs.mkdirSync(programs, { recursive: true }); } catch {}
  const lnk = path.join(programs, APP_NAME + ".lnk");
  if (!fs.existsSync(ico)) log("Icon file missing (" + ico + "); Windows will use a generic one.");
  const esc = (s) => s.replace(/'/g, "''");
  const ps = [
    "$ErrorActionPreference = 'Stop';",
    "try {",
    "$s = (New-Object -ComObject WScript.Shell).CreateShortcut('" + esc(lnk) + "');",
    "$s.TargetPath = '" + esc(process.execPath) + "';",
    "$s.Arguments = '\"" + esc(cli) + "\" desktop';",
    "$s.IconLocation = '" + esc(ico) + "';",
    "$s.WorkingDirectory = '" + esc(APP_DIR) + "';",
    "$s.Save()",
    "} catch { Write-Error $_; exit 1 }",
  ].join(" ");

  // powershell.exe first, then pwsh: a Windows install always has the former,
  // but a stripped-down or PowerShell 7-only box may only have the latter.
  let r = { status: null, error: new Error("powershell not started") };
  for (const shell of ["powershell", "pwsh"]) {
    r = spawnSync(shell, ["-NoProfile", "-Command", ps], { stdio: "inherit" });
    if (!r.error) break;
  }

  // Three different failures, each with its own fix, so say which one it was.
  if (r.error) {
    err("Could not run PowerShell (" + r.error.message + ").");
  } else if (r.status !== 0) {
    err("PowerShell could not create the shortcut (exit " + r.status + ").");
  } else if (!fs.existsSync(lnk)) {
    // Reported success but wrote nothing - worth catching rather than trusting.
    err("PowerShell reported success but " + lnk + " was not created.");
  } else {
    log("Installed Start Menu shortcut: " + lnk);
    return;
  }
  err("You can still run the app with:  kirinuki desktop");
}

function cmdDesktopUninstall() {
  let removed = false;
  // macOS
  for (const base of ["/Applications", path.join(os.homedir(), "Applications")]) {
    const a = path.join(base, APP_NAME + ".app");
    if (fs.existsSync(a)) { run("rm", ["-rf", a]); removed = true; log("Removed " + a); }
  }
  // Linux
  const dl = path.join(os.homedir(), ".local", "share", "applications", "kirinuki.desktop");
  if (fs.existsSync(dl)) { try { fs.unlinkSync(dl); removed = true; log("Removed " + dl); } catch {} }
  if (fs.existsSync(LINUX_LAUNCHER)) { try { fs.unlinkSync(LINUX_LAUNCHER); } catch {} }
  // Windows
  const wl = path.join(startMenuDir(), APP_NAME + ".lnk");
  if (fs.existsSync(wl)) { try { fs.unlinkSync(wl); removed = true; log("Removed " + wl); } catch {} }
  if (!removed) log("No installed app/shortcut found.");
}

// --- uninstall -----------------------------------------------------------
function dirSizeBytes(dir) {
  let total = 0;
  let stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) { try { total += fs.statSync(p).size; } catch {} }
    }
  }
  return total;
}

function fmtSize(bytes) {
  if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(1) + " GB";
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(0) + " MB";
  return Math.max(1, Math.round(bytes / 1024)) + " KB";
}

function modelCacheDirs() {
  const dirs = [];
  if (fs.existsSync(VENV_PY)) {
    const code = "from rembg.sessions.base import BaseSession as B; print(B.rembg_home()); print(B.legacy_home())";
    const r = spawnSync(VENV_PY, ["-c", code], { encoding: "utf8" });
    if (r.status === 0) {
      for (const line of (r.stdout || "").split("\n").map((s) => s.trim()).filter(Boolean)) {
        if (fs.existsSync(line)) dirs.push(line);
      }
    }
  }

  if (!dirs.length) {
    const home = os.homedir();
    const xdg = process.env.XDG_DATA_HOME;
    const legacy = process.env.U2NET_HOME || path.join(xdg || home, ".u2net");
    const primary = process.env.U2NET_HOME
      ? legacy
      : (process.env.REMBG_HOME || (xdg ? path.join(xdg, "rembg") : path.join(home, ".rembg")));
    for (const d of [primary, legacy]) {
      if (fs.existsSync(d)) dirs.push(d);
    }
  }
  return [...new Set(dirs)];
}

function rmrf(target) {
  try { fs.rmSync(target, { recursive: true, force: true }); return true; }
  catch (e) { err("Could not remove " + target + ": " + e.message); return false; }
}

async function cmdUninstall(rest) {
  const flags = rest.map((a) => a.toLowerCase());
  const assumeYes = flags.includes("--yes") || flags.includes("-y");
  const keepModels = flags.includes("--keep-models");

  // Stop a background server first: on Windows a running python.exe holds its
  // own files open and the directory refuses to go.
  const pid = readPid();
  if (pid && pidAlive(pid)) { log("Stopping the background server first..."); await cmdStop(); }

  const inside = (parent, child) => {
    const rel = path.relative(path.resolve(parent), path.resolve(child));
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  if (inside(HOME, APP_DIR)) {
    err("Refusing to delete " + HOME + ": it contains the app itself (" + APP_DIR + ").");
    err("RBL_HOME should point at the state directory, not the installed package.");
    process.exit(1);
  }

  const targets = [];
  if (fs.existsSync(HOME)) targets.push({ path: HOME, what: "Python environment and desktop runtime" });
  if (!keepModels) {
    for (const d of modelCacheDirs()) targets.push({ path: d, what: "downloaded models" });
  }

  cmdDesktopUninstall();

  if (!targets.length) {
    log("Nothing left to remove.");
    log("The `kirinuki` command itself is removed with:  npm uninstall -g kirinuki");
    return;
  }

  let total = 0;
  log("This will permanently delete:");
  for (const t of targets) {
    const size = dirSizeBytes(t.path);
    total += size;
    process.stdout.write(`     ${t.path}  (${t.what}, ${fmtSize(size)})\n`);
  }
  process.stdout.write(`   Total: ${fmtSize(total)}\n`);
  if (keepModels) log("Keeping the downloaded models (--keep-models).");

  if (!assumeYes) {
    err("\nNothing has been deleted yet. Re-run with --yes to go ahead:");
    err("  kirinuki uninstall --yes");
    err("Add --keep-models to keep the downloaded models.");
    return;
  }

  for (const t of targets) {
    if (rmrf(t.path)) log("Removed " + t.path);
  }
  log("Done. " + fmtSize(total) + " freed.");
  log("The `kirinuki` command itself is removed with:  npm uninstall -g kirinuki");
}

function cmdHelp() {
  process.stdout.write(`
kirinuki — remove image backgrounds locally

Usage:
  kirinuki web                     Start the web server (foreground, Ctrl+C to stop)
  kirinuki start                   Start the server in the background
  kirinuki stop [--force]          Stop the background server (--force skips
                                   the check that the pid is still ours)
  kirinuki init                    Set up and download the default model
  kirinuki desktop                 Open as a desktop app (Electron)
  kirinuki desktop install         Install as an app (macOS .app / Linux launcher / Windows shortcut)
  kirinuki desktop uninstall       Remove the installed app/shortcut
  kirinuki models ls               List models and which are downloaded
  kirinuki models pull --model X   Download a model
  kirinuki models rm   --model X   Delete a downloaded model
  kirinuki update                  Update to the latest version
  kirinuki uninstall               Remove the environment, models and shortcut
                                   (shows what it would delete; --yes to go
                                   ahead, --keep-models to keep the models)
  kirinuki version                 Print the installed version
  kirinuki help                    Show this help

Env: HOST (default 127.0.0.1), PORT (default 7860)
`);
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = (argv[0] || "web").toLowerCase();
  const rest = argv.slice(1);
  switch (cmd) {
    case "web": case "serve": return cmdWeb();
    case "start": case "up": return void cmdStart();
    case "stop": case "down": return cmdStop(rest);
    case "init": case "setup": return cmdInit();
    case "desktop": case "app": return cmdDesktop(rest);
    case "models": case "model": return cmdModels(rest);
    case "update": case "upgrade": return cmdUpdate();
    case "uninstall": return cmdUninstall(rest);
    case "version": case "--version": case "-v": return void process.stdout.write((currentVersion() || "unknown") + "\n");
    case "help": case "-h": case "--help": return cmdHelp();
    default:
      err(`Unknown command: ${cmd}\n`); cmdHelp(); process.exit(1);
  }
}
main();
