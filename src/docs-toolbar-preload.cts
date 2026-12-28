// Minimal preload for the 36px top chrome bar of the Docs System MiniApp singleton window.
import { contextBridge, ipcRenderer } from "electron";

const prefix = "arkme-docs-miniapp:";

contextBridge.exposeInMainWorld(
  "arkmeDocsToolbar",
  Object.freeze({
    refresh: () => ipcRenderer.invoke(prefix + "toolbar-action", { action: "refresh" }),
    openMoreMenu: (anchor?: { x: number; y: number }) =>
      ipcRenderer.invoke(prefix + "toolbar-action", { action: "more-menu", anchor }),
    openInBrowser: () => ipcRenderer.invoke(prefix + "toolbar-action", { action: "open-in-browser" }),
    copyLink: () => ipcRenderer.invoke(prefix + "toolbar-action", { action: "copy-link" }),
    onState: (listener: (state: unknown) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, state: unknown) => listener(state);
      ipcRenderer.on(prefix + "toolbar-state", wrapped);
      return () => {
        ipcRenderer.removeListener(prefix + "toolbar-state", wrapped);
      };
    },
  })
);
