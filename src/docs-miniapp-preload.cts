// Narrow sandboxed preload for the first-party online Jotmo Docs WebContentsView.
// Exposes ONLY JotmoBridgeHost response relay for web.docs.* calls — zero Electron IPC or Node APIs.
import { contextBridge, ipcRenderer } from "electron";

const MAX_MESSAGE_BYTES = 64 * 1024;
const ALLOWED_METHODS = new Set([
  "web.docs.getBrowserHandoffTarget",
  "web.docs.navigate",
  "web.docs.setHostInsets",
]);

contextBridge.exposeInMainWorld(
  "JotmoBridgeHost",
  Object.freeze({
    postMessage(raw: unknown): void {
      if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_MESSAGE_BYTES) return;
      try {
        const parsed = JSON.parse(raw) as {
          v?: unknown;
          id?: unknown;
          type?: unknown;
          method?: unknown;
          result?: unknown;
        };
        if (
          parsed?.v === 1 &&
          parsed.type === "response" &&
          typeof parsed.id === "string" &&
          typeof parsed.method === "string" &&
          ALLOWED_METHODS.has(parsed.method)
        ) {
          ipcRenderer.send("arkme-docs-miniapp:bridge-reply", {
            id: parsed.id,
            method: parsed.method,
            result: parsed.result ?? null,
          });
        }
      } catch {
        // Ignore malformed non-JSON messages
      }
    },
  })
);
