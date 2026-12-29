"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("starcellDesktop", Object.freeze({
  platform: process.platform,
  isFullscreen: () => ipcRenderer.invoke("starcell:isFullscreen"),
  toggleFullscreen: () => ipcRenderer.invoke("starcell:toggleFullscreen"),
  quit: () => ipcRenderer.invoke("starcell:quit"),
  listSaveSlots: () => ipcRenderer.invoke("starcell:listSaveSlots"),
  readSaveSlot: (slotId) => ipcRenderer.invoke("starcell:readSaveSlot", slotId),
  writeSaveSlot: (slotId, payload) => ipcRenderer.invoke("starcell:writeSaveSlot", slotId, payload),
  deleteSaveSlot: (slotId) => ipcRenderer.invoke("starcell:deleteSaveSlot", slotId),
}));
