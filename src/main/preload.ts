// The only bridge between the windows and the main process. Pages get these calls and nothing else
// (no Node, no API key).

import { contextBridge, ipcRenderer } from "electron";
import type { AppState, Bridge } from "../shared/types";

const bridge: Bridge = {
  getState: () => ipcRenderer.invoke("state:get"),
  onState(listener) {
    const handler = (_e: unknown, s: AppState) => listener(s);
    ipcRenderer.on("state", handler);
    return () => ipcRenderer.removeListener("state", handler);
  },
  setApiKey: (key) => ipcRenderer.invoke("leetify:set-key", key),
  clearApiKey: () => ipcRenderer.invoke("leetify:clear-key"),
  setHotkey: (which, hotkey) => ipcRenderer.invoke("hotkey:set", which, hotkey),
  resetHotkeys: () => ipcRenderer.invoke("hotkey:reset"),
  setStartWithWindows: (on) => ipcRenderer.invoke("startup:set", on),
  setAutoOpenFriendsList: (on) => ipcRenderer.invoke("friends-window:set", on),
  pauseHotkeys: (paused) => ipcRenderer.invoke("hotkey:pause", paused),
  rescan: () => ipcRenderer.invoke("scan:rescan"),
  copyDiagnostics: () => ipcRenderer.invoke("diagnostics:copy"),
  toggleOverlay: () => ipcRenderer.invoke("overlay:toggle"),
  toggleDetail: () => ipcRenderer.invoke("overlay:detail"),
  setOverlaySize: (width, height) => ipcRenderer.invoke("overlay:size", width, height),
  cyclePlayer: () => ipcRenderer.invoke("overlay:cycle"),
  previousPlayer: () => ipcRenderer.invoke("overlay:previous"),
  setSiren: (on) => ipcRenderer.invoke("siren:set", on),
  testSiren: () => ipcRenderer.invoke("siren:test"),
  openSirenIgnoreList: () => ipcRenderer.invoke("siren:open-ignore-list"),
  openPlayer: (steamId) => ipcRenderer.invoke("player:open", steamId),
  addPlayer: (input) => ipcRenderer.invoke("player:add", input),
  removePlayer: (steamId) => ipcRenderer.invoke("player:remove", steamId),
  openLeetify: () => ipcRenderer.invoke("leetify:open"),
  openDeveloperPage: () => ipcRenderer.invoke("leetify:developer"),
  openSteamDeveloper: () => ipcRenderer.invoke("steam:open-developer"),
  setSteamApiKey: (key) => ipcRenderer.invoke("steam:set-key", key),
  clearSteamApiKey: () => ipcRenderer.invoke("steam:clear-key"),
  updateCheck: () => ipcRenderer.invoke("update:check"),
  openReleases: () => ipcRenderer.invoke("update:open-releases"),
};

contextBridge.exposeInMainWorld("cs2clean", bridge);
