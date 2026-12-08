const { BrowserWindow, ipcMain } = require("electron");

// How long a closing window waits for its renderer to save pending edits,
// then for project writes still running.
const CLOSE_FLUSH_TIMEOUT_MS = 4000;
const CLOSE_WRITES_TIMEOUT_MS = 10000;
let nextCloseRequestId = 1;

function settleWithin(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise((resolve) => { timer = setTimeout(resolve, ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Asks the window's renderer to save what's pending; resolves on its answer.
function requestRendererFlush(win) {
  const contents = win.webContents;
  if (contents.isDestroyed() || contents.isCrashed()) return Promise.resolve();
  const requestId = nextCloseRequestId++;
  return new Promise((resolve) => {
    const onReady = (event, id) => {
      if (event.sender !== contents || id !== requestId) return;
      done();
    };
    const done = () => {
      ipcMain.removeListener("window:closeReady", onReady);
      contents.removeListener("destroyed", done);
      resolve();
    };
    ipcMain.on("window:closeReady", onReady);
    contents.once("destroyed", done);
    contents.send("window:closeRequest", requestId);
  });
}

// The first close of a window is held while its edits and the project writes
// they start land, each for a few seconds at most; then it closes for real.
// `waitForWrites` settles once no project write is left, `isQuitting` says the
// quit already began (the window closing again quits instead), and `quit`
// resumes it.
function holdCloseForSaves(win, { waitForWrites, isQuitting = () => false, quit = () => {} }) {
  let state = "open";
  win.on("close", (event) => {
    if (state === "flushed") return;
    event.preventDefault();
    if (state === "flushing") return;
    state = "flushing";
    settleWithin(requestRendererFlush(win), CLOSE_FLUSH_TIMEOUT_MS)
      .then(() => settleWithin(waitForWrites(), CLOSE_WRITES_TIMEOUT_MS))
      .then(() => {
        state = "flushed";
        if (isQuitting()) quit();
        else if (!win.isDestroyed()) win.close();
      });
  });
}

// A page closing its own window (window.close()) destroys it without the
// window's "close" event, so the hold above never runs; its preload asks here
// instead, and the window closes through the hold as the title bar does.
function registerCloseGuardIpc() {
  ipcMain.on("window:closeWindow", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) win.close();
  });
}

module.exports = { holdCloseForSaves, registerCloseGuardIpc };
