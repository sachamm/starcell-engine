"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("starcellDesktop", Object.freeze({
  platform: process.platform,
  isFullscreen: () => ipcRenderer.invoke("starcell:isFullscreen"),
  toggleFullscreen: () => ipcRenderer.invoke("starcell:toggleFullscreen"),
  quit: () => ipcRenderer.invoke("starcell:quit"),
  listSaveSlots: () => ipcRenderer.invoke("starcell:listSaveSlots"),
  readDesktopSlot: slotId => ipcRenderer.invoke("starcell:readDesktopSlot", slotId),
  readDesktopSlots: () => ipcRenderer.invoke("starcell:readDesktopSlots"),
  writeDesktopSlot: (slotId, origin, envelope, expectedToken, options) =>
    ipcRenderer.invoke("starcell:writeDesktopSlot", slotId, origin, envelope, expectedToken, options),
  deleteDesktopSlot: (slotId, deletedThroughGen, deletedAtIso, expectedToken, options) =>
    ipcRenderer.invoke("starcell:deleteDesktopSlot", slotId, deletedThroughGen, deletedAtIso, expectedToken, options),
}));
