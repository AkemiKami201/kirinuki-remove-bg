"""Static guards for electron/main.js.

The suite has no display to open an Electron window on, so these read the main
process as text. Each one maps to a defect that shipped in the desktop app.
"""

from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
MAIN = ROOT / "electron" / "main.js"
CLI = ROOT / "bin" / "cli.js"


@pytest.fixture(scope="module")
def main():
    return MAIN.read_text(encoding="utf-8")


def body_of(src, marker, end="\n}"):
    start = src.index(marker)
    return src[start : src.index(end, start)]


def test_only_one_instance_runs():
    """A second launch opened a second window on the first one's server, and
    closing the first stopped the server under the second."""
    src = MAIN.read_text(encoding="utf-8")
    assert "app.requestSingleInstanceLock()" in src
    assert 'app.on("second-instance"' in src


def test_reopening_a_window_starts_the_server_again(main):
    """On macOS the app outlives its windows; the server was stopped with the
    last window and never started again, so reopening hung on the splash."""
    body = body_of(main, "async function loadApp(")
    assert "startServer()" in body, "each window load must make sure a server runs"
    assert "createWindow()" in body_of(main, "async function onReady(")
    assert "loadApp(win)" in body_of(main, "function createWindow(")


def test_a_server_that_dies_while_starting_is_reported_at_once(main):
    """Its output was discarded and nobody watched the process, so a failed
    start meant minutes of splash screen and a message with no cause."""
    start = body_of(main, "function startServer(")
    assert '"pipe"' in start, "the server's output must be captured"
    assert 'child.on("exit"' in start and 'child.on("error"' in start
    wait = body_of(main, "async function waitUp(")
    assert "server !== child" in wait, "waiting must stop when the child exits"
    assert '"exited"' in wait
    err = body_of(main, "async function showServerError(")
    assert "logTail" in err and "LOG_PATH" in err


def test_a_crash_after_startup_is_noticed(main):
    body = body_of(main, "function onServerGone(")
    assert "child.expectedExit" in body, "a deliberate stop is not a crash"
    assert "showServerError(" in body


def test_quitting_during_startup_is_not_an_error(main):
    body = body_of(main, "async function loadApp(")
    assert "child.expectedExit" in body


def test_a_port_held_by_another_app_is_named(main):
    body = body_of(main, "async function loadApp(")
    assert "portInUse()" in body
    assert "already used by another application" in body


def test_downloads_skip_the_save_dialog(main):
    """Electron asks where to save every download, so a batch opened one
    dialog per file."""
    body = body_of(main, "function saveDownloadsDirectly(")
    assert '"will-download"' in body
    assert "item.setSavePath(" in body
    assert 'app.getPath("downloads")' in body
    assert "fs.existsSync(candidate)" in body_of(main, "function freePath(")


def test_only_our_own_pages_open_in_the_app(main):
    """A plain prefix check let http://host:78600 pass for http://host:7860."""
    body = body_of(main, "function createWindow(")
    assert 'url.startsWith(URL + "/")' in body


def test_electron_major_is_pinned():
    cli = CLI.read_text(encoding="utf-8")
    assert "electron@latest" not in cli
    assert "electron@${ELECTRON_VERSION}" in cli
    assert "const ELECTRON_MAJOR = 45;" in cli


def test_older_electron_installs_are_upgraded():
    """npm only ran when the package was missing, so an existing install kept
    its old Electron forever."""
    cli = CLI.read_text(encoding="utf-8")
    body = body_of(cli, "function ensureElectron(")
    assert "installedElectronMajor(desktopDir)" in body
    assert "have < ELECTRON_MAJOR" in body


def test_window_size_and_position_are_remembered(main):
    save = body_of(main, "function saveWindowState(")
    assert "win.getNormalBounds()" in save, "the restore size, even when maximized"
    assert "isMaximized()" in save
    load = body_of(main, "function loadWindowState(")
    assert "screen.getAllDisplays()" in load, (
        "a position on a monitor that is gone would open the window off-screen"
    )
    create = body_of(main, "function createWindow(")
    assert "loadWindowState()" in create
    assert 'win.on("close", () => saveWindowState(win))' in create


def test_the_server_exits_with_the_app(main):
    """If Electron dies without stopping it, the server kept its models in
    memory with nothing left to talk to."""
    body = body_of(main, "function startServer(")
    assert "RBL_PARENT_PID: String(process.pid)" in body
