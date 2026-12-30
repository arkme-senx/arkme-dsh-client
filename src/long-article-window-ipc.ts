import { BrowserWindow, ipcMain } from "electron";
import { openExternalBrowser } from "./external-browser.js";
import { LongArticleWindows } from "./long-article-windows.js";
const prefix = "arkme-long-article:";
export function installLongArticleWindowIpc(options: {
  main(): BrowserWindow | null;
  origin(): string | null;
  scope(): string;
  preload(): string;
  conversationSender?(id: number): boolean;
  changed?(): void;
  quitTimeoutMs?: number;
  onQuitTimeout?(windowIds: number[]): void;
  onQuitWaiting?(windowIds: number[]): void;
  canOpen?(): boolean;
}): LongArticleWindows {
  const sameOrigin = (url: string) => { try { return new URL(url).origin === options.origin(); } catch { return false; } };
  const childOrigins = new Map<number, string>();
  const manager = new LongArticleWindows({
    scope: options.scope,
    ...(options.quitTimeoutMs === undefined ? {} : { quitTimeoutMs: options.quitTimeoutMs }),
    ...(options.onQuitTimeout === undefined ? {} : { onQuitTimeout: options.onQuitTimeout }),
    ...(options.onQuitWaiting === undefined ? {} : { onQuitWaiting: options.onQuitWaiting }),
    ...(options.canOpen === undefined ? {} : { canOpen: options.canOpen }),
    probeResponsive: async id => {
      const window = BrowserWindow.getAllWindows().find(item => !item.isDestroyed() && item.webContents.id === id);
      if (!window || window.webContents.isDestroyed?.() === true || window.webContents.isCrashed?.() === true) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          window.webContents.executeJavaScript("1", false),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("Long article responsiveness probe timed out")), 1_000);
            timer.unref?.();
          }),
        ]);
        return true;
      } catch {
        return false;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    notify: value => { options.changed?.(); const main = options.main(); if (main && !main.isDestroyed()) main.webContents.send(prefix + "created", value); },
    create: target => {
      const main = options.main();
      if (!main || main.isDestroyed() || !sameOrigin(main.webContents.getURL())) throw new Error("Arkme is not ready");
      const url = new URL(main.webContents.getURL()); url.search = "?arkmeLongArticle=1"; url.hash = "";
      const window = new BrowserWindow({ width: target.surface ? 1280 : 960, height: 800, minWidth: 640, minHeight: 520, show: false,
        title: target.surface === "location" ? "Arkme · 位置" : target.surface === "library" ? "Arkme · 长文" : "Arkme", frame: true, titleBarStyle: "default", backgroundColor: "#ffffff", autoHideMenuBar: true,
        webPreferences: { session: main.webContents.session, preload: options.preload(), contextIsolation: true,
          nodeIntegration: false, sandbox: true, webSecurity: true },
      });
      childOrigins.set(window.webContents.id, url.origin);
      const childId = window.webContents.id;
      window.on("closed", () => childOrigins.delete(childId));
      window.webContents.on("will-attach-webview", event => event.preventDefault());
      // The editor must stay on its boot page. Links are handled in a system browser.
      window.webContents.on("will-navigate", (event, destination) => { if (destination !== url.href) event.preventDefault(); });
      window.webContents.on("will-redirect", event => event.preventDefault());
      window.webContents.setWindowOpenHandler(({ url: destination }) => {
        try { if (["https:", "http:"].includes(new URL(destination).protocol)) void openExternalBrowser(window, destination); } catch {}
        return { action: "deny" };
      });
      window.webContents.on("render-process-gone", () => { manager.finishClose(window.webContents.id); });
      return {
        id: window.webContents.id, show: () => window.show(), focus: () => window.focus(), restore: () => window.restore(),
        isMinimized: () => window.isMinimized(),
        close: () => { if (!window.isDestroyed()) window.close(); },
        destroy: () => { if (!window.isDestroyed()) window.destroy(); },
        load: () => window.loadURL(url.href),
        send: (event, value) => {
          if (window.isDestroyed() || window.webContents.isDestroyed?.() === true || window.webContents.isCrashed?.() === true) {
            throw new Error("Long article renderer is unavailable");
          }
          window.webContents.send(prefix + event, value);
        },
        on: (event: "close" | "closed", listener: (...args: any[]) => void) => { window.on(event as "close", listener); },
      };
    },
  });
  const trusted = (event: Electron.IpcMainInvokeEvent) => event.senderFrame !== null
    && event.senderFrame === event.sender.mainFrame && sameOrigin(event.senderFrame.url);
  const mainSender = (event: Electron.IpcMainInvokeEvent) => trusted(event) && event.sender.id === options.main()?.webContents.id;
  const childSender = (event: { sender: Electron.WebContents; senderFrame: Electron.WebFrameMain | null }) => {
    if (event.senderFrame === null || event.senderFrame !== event.sender.mainFrame || !manager.context(event.sender.id)) return false;
    try { return new URL(event.senderFrame.url).origin === childOrigins.get(event.sender.id); } catch { return false; }
  };
  ipcMain.on?.(prefix + "close-ack", event => { if (childSender(event)) manager.markCloseAcknowledged(event.sender.id); });
  ipcMain.handle(prefix + "account", (event, account: unknown) => {
    if (!mainSender(event) || (account !== null && (typeof account !== "string" || account.length > 256))) return false;
    manager.setAccount(account as string | null); return true;
  });
  ipcMain.handle(prefix + "open", async (event, value: unknown) => {
    if (!mainSender(event) && !(trusted(event) && options.conversationSender?.(event.sender.id)) && !(childSender(event) && manager.isActive(event.sender.id) && manager.context(event.sender.id)?.surface === "library")) throw new Error("Untrusted article opener");
    await manager.open(value); return true;
  });
  ipcMain.handle(prefix + "navigate", (event, value: unknown) => {
    if (!childSender(event) || !manager.isActive(event.sender.id) || manager.context(event.sender.id)?.surface !== "location") return false;
    if (!value || typeof value !== "object" || JSON.stringify(value).length > 65536) return false;
    const target = value as { source?: { sourceRef?: unknown }; recordUid?: unknown; sendAtMillis?: unknown; recordOwnerUserId?: unknown };
    if (!target.source || typeof target.source.sourceRef !== "string" || !target.source.sourceRef || typeof target.recordUid !== "string" || !target.recordUid || (target.sendAtMillis !== undefined && (typeof target.sendAtMillis !== "number" || !Number.isFinite(target.sendAtMillis)))) return false;
    const main = options.main();
    if (!main || main.isDestroyed() || !sameOrigin(main.webContents.getURL())) return false;
    main.webContents.send(prefix + "navigate", { ...target, accountKey: manager.context(event.sender.id)!.accountKey });
    if (main.isMinimized()) main.restore();
    main.show(); main.focus();
    return true;
  });
  ipcMain.handle(prefix + "changed", event => {
    if (!childSender(event) || !manager.isActive(event.sender.id) || manager.context(event.sender.id)?.surface === "location") return false;
    options.changed?.();
    const main = options.main();
    if (main && !main.isDestroyed()) main.webContents.send(prefix + "changed");
    for (const window of BrowserWindow.getAllWindows()) {
      if (manager.isActive(window.webContents.id) && manager.context(window.webContents.id)?.surface === "library") window.webContents.send(prefix + "changed");
    }
    return true;
  });
  ipcMain.handle(prefix + "context", event => childSender(event) ? manager.context(event.sender.id) : null);
  ipcMain.handle(prefix + "ready", event => { if (childSender(event)) manager.ready(event.sender.id); });
  ipcMain.handle(prefix + "active", event => childSender(event) && manager.isActive(event.sender.id));
  ipcMain.handle(prefix + "close", event => { if (childSender(event)) manager.finishClose(event.sender.id); });
  ipcMain.handle(prefix + "cancel-close", event => { if (childSender(event)) manager.cancelClose(); });
  ipcMain.handle(prefix + "published", (event, item: unknown) => childSender(event) && manager.created(event.sender.id, item));
  return manager;
}
