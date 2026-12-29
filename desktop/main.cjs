"use strict";

const { app, BrowserWindow, ipcMain, session } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const SLOT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_SAVE_BYTES = 16 * 1024 * 1024;

function getSavesDir() {
  const dir = path.join(app.getPath("userData"), "saves");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveSlotPath(slotId) {
  if (typeof slotId !== "string" || !SLOT_ID_RE.test(slotId)) {
    throw new Error("Invalid save slot identifier.");
  }
  const savesDir = getSavesDir();
  const target = path.resolve(savesDir, `${slotId}.json`);
  const rel = path.relative(savesDir, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Save slot path escapes saves directory.");
  }
  return target;
}

function installStrictCsp() {
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "media-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
  ].join("; ");

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = { ...details.responseHeaders };
    responseHeaders["Content-Security-Policy"] = [csp];
    callback({ responseHeaders });
  });
}

function registerIpcHandlers(getMainWindow) {
  ipcMain.handle("starcell:isFullscreen", () => {
    const win = getMainWindow();
    return win ? win.isFullScreen() : false;
  });

  ipcMain.handle("starcell:toggleFullscreen", () => {
    const win = getMainWindow();
    if (!win) return false;
    const next = !win.isFullScreen();
    win.setFullScreen(next);
    return next;
  });

  ipcMain.handle("starcell:quit", () => {
    app.quit();
  });

  ipcMain.handle("starcell:listSaveSlots", () => {
    const savesDir = getSavesDir();
    const files = fs.readdirSync(savesDir);
    return files
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -5))
      .filter((id) => SLOT_ID_RE.test(id))
      .sort();
  });

  ipcMain.handle("starcell:readSaveSlot", (_event, slotId) => {
    const target = resolveSlotPath(slotId);
    if (!fs.existsSync(target)) {
      return null;
    }
    return fs.readFileSync(target, "utf8");
  });

  ipcMain.handle("starcell:writeSaveSlot", (_event, slotId, payload) => {
    if (typeof payload !== "string" || Buffer.byteLength(payload, "utf8") > MAX_SAVE_BYTES) {
      throw new Error("Save payload must be a UTF-8 string within size limits.");
    }
    const target = resolveSlotPath(slotId);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, payload, "utf8");
    fs.renameSync(tmp, target);
    return true;
  });

  ipcMain.handle("starcell:deleteSaveSlot", (_event, slotId) => {
    const target = resolveSlotPath(slotId);
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
      return true;
    }
    return false;
  });
}

let mainWindow = null;

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: "#0B0F14",
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event, targetUrl) => {
    if (!targetUrl.startsWith("file://")) {
      event.preventDefault();
    }
  });
  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (input.type === "keyDown" && input.key === "F11" && mainWindow) {
      event.preventDefault();
      mainWindow.setFullScreen(!mainWindow.isFullScreen());
    }
  });

  mainWindow.once("ready-to-show", () => {
    if (mainWindow) {
      mainWindow.show();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  const indexPath = path.join(__dirname, "web", "index.html");
  void mainWindow.loadFile(indexPath);
}

app.whenReady().then(() => {
  installStrictCsp();
  registerIpcHandlers(() => mainWindow);
  createMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
