// PARITY_SPEC: docs/feature-parity/miniapp-desktop-window.md
import { BrowserWindow, ipcMain, nativeTheme, screen } from "electron";
import { openExternalBrowser } from "./external-browser.js";
import {
  clampMiniAppWindowBounds,
  MINIAPP_WINDOW_MIN_HEIGHT,
  MINIAPP_WINDOW_MIN_WIDTH,
  MINIAPP_WINDOW_NATIVE_HEADER_HEIGHT_PX,
  MiniAppWindows,
  resolveMiniAppTitleBarOverlay,
  resolveMiniAppWindowChrome,
  type MiniAppWindowBoundsRequest,
  type MiniAppWindowOpenGuardResult,
} from "./miniapp-windows.js";

const prefix = "arkme-miniapp:";

function formatMiniAppTitle(title: string, appName: string): string {
  const cleanTitle = title.trim();
  const cleanApp = appName.trim();
  if (!cleanTitle) return cleanApp || "Arkme";
  if (!cleanApp || cleanTitle.includes(cleanApp)) return cleanTitle;
  return `${cleanTitle} · ${cleanApp}`;
}

function miniAppWindowBackgroundColor(): string {
  return nativeTheme.shouldUseDarkColors ? "#17191d" : "#ffffff";
}

function isExternalWebUrl(destination: string, mainOrigin: string | null): boolean {
  try {
    const parsed = new URL(destination);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (mainOrigin !== null && parsed.origin === mainOrigin) return false;
    if (
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")
      && parsed.pathname.startsWith("/miniapp-preview/")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function installMiniAppWindowIpc(options: {
  main(): BrowserWindow | null;
  origin(): string | null;
  scope(): string;
  preload(): string;
  appName?: () => string;
  conversationSender?(id: number): boolean;
  canOpen?(): MiniAppWindowOpenGuardResult;
}): MiniAppWindows {
  const sameOrigin = (url: string) => {
    try {
      const origin = options.origin();
      return origin !== null && new URL(url).origin === origin;
    } catch {
      return false;
    }
  };
  const childOrigins = new Map<number, string>();
  const resolveAppName = () => options.appName?.() ?? "即我";

  const safeSend = (window: BrowserWindow | null | undefined, channel: string, value?: unknown): void => {
    if (!window || window.isDestroyed()) return;
    if (window.webContents.isDestroyed?.() === true || window.webContents.isCrashed?.() === true) return;
    try {
      window.webContents.send(channel, value);
    } catch {}
  };

  const manager = new MiniAppWindows({
    scope: options.scope,
    ...(options.canOpen ? { canOpen: options.canOpen } : {}),
    resolveChrome: preferredChrome => resolveMiniAppWindowChrome(
      preferredChrome,
      process.platform,
      { disableUnified: process.env.ARKME_MINIAPP_DISABLE_UNIFIED_CHROME === "1" },
    ),
    notifyClosed: payload => {
      safeSend(options.main(), prefix + "closed", payload);
    },
    notifyPrefillArko: payload => {
      const main = options.main();
      if (!main || main.isDestroyed()) return;
      safeSend(main, prefix + "prefill-arko", payload);
      if (main.isMinimized()) main.restore();
      main.show();
      main.focus();
    },
    create: (target, existingCount) => {
      const main = options.main();
      if (!main || main.isDestroyed() || !sameOrigin(main.webContents.getURL())) {
        throw new Error("Arkme 尚未就绪");
      }
      const url = new URL(main.webContents.getURL());
      url.search = "?arkmeMiniApp=1";
      url.hash = "";

      const anchorBounds = main.getBounds();
      const workArea = screen.getDisplayMatching(anchorBounds).workArea;
      const initial = clampMiniAppWindowBounds(target.initialBounds, workArea, {
        anchorBounds,
        cascadeIndex: existingCount,
      });

      const resolvedChrome = target.resolvedChrome ?? { mode: "native" as const, heightPx: MINIAPP_WINDOW_NATIVE_HEADER_HEIGHT_PX };
      const supportsCommandBridge = target.preferredChrome === "unified-v1";
      const macTrafficLightPosition = { x: 12, y: 12 };
      const chromeOptions: Partial<Electron.BrowserWindowConstructorOptions> =
        resolvedChrome.mode === "unified-mac"
          ? {
              frame: true,
              titleBarStyle: "hidden",
              trafficLightPosition: macTrafficLightPosition,
            }
          : resolvedChrome.mode === "unified-win"
            ? {
                frame: true,
                titleBarStyle: "hidden",
                titleBarOverlay: resolveMiniAppTitleBarOverlay(nativeTheme.shouldUseDarkColors),
              }
            : {
                frame: true,
                titleBarStyle: "default",
              };

      const window = new BrowserWindow({
        x: initial.x,
        y: initial.y,
        width: initial.width,
        height: initial.height,
        minWidth: Math.min(MINIAPP_WINDOW_MIN_WIDTH, workArea.width),
        minHeight: Math.min(MINIAPP_WINDOW_MIN_HEIGHT, workArea.height),
        show: false,
        title: formatMiniAppTitle(target.title, resolveAppName()),
        ...chromeOptions,
        backgroundColor: miniAppWindowBackgroundColor(),
        autoHideMenuBar: true,
        modal: false,
        alwaysOnTop: false,
        resizable: true,
        minimizable: true,
        maximizable: true,
        webPreferences: {
          session: main.webContents.session,
          preload: options.preload(),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true,
        },
      });

      const childId = window.webContents.id;
      childOrigins.set(childId, url.origin);

      const onThemeUpdated = () => {
        if (!window.isDestroyed()) {
          window.setBackgroundColor(miniAppWindowBackgroundColor());
          if (resolvedChrome.mode === "unified-win" && typeof window.setTitleBarOverlay === "function") {
            window.setTitleBarOverlay(resolveMiniAppTitleBarOverlay(nativeTheme.shouldUseDarkColors));
          }
        }
      };
      nativeTheme.on("updated", onThemeUpdated);
      window.on("enter-full-screen", () => {
        safeSend(window, prefix + "chrome-state", { isFullScreen: true });
      });
      window.on("leave-full-screen", () => {
        if (resolvedChrome.mode === "unified-mac" && !window.isDestroyed() && typeof window.setWindowButtonPosition === "function") {
          window.setWindowButtonPosition(macTrafficLightPosition);
        }
        safeSend(window, prefix + "chrome-state", { isFullScreen: false });
      });
      window.on("closed", () => {
        childOrigins.delete(childId);
        nativeTheme.off("updated", onThemeUpdated);
      });

      window.webContents.on("will-attach-webview", event => event.preventDefault());
      // Main frame must stay pinned to the miniapp boot document; sandboxed iframes
      // on the isolated loopback port load in subframes and are unaffected by will-navigate.
      window.webContents.on("will-navigate", (event, destination) => {
        if (destination !== url.href) event.preventDefault();
      });
      window.webContents.on("will-redirect", (event, _url, _isInPlace, isMainFrame) => {
        if (isMainFrame) event.preventDefault();
      });
      window.webContents.setWindowOpenHandler(({ url: destination }) => {
        if (isExternalWebUrl(destination, options.origin())) {
          void openExternalBrowser(window, destination);
        }
        return { action: "deny" };
      });
      window.webContents.on("before-input-event", (event, input) => {
        if (input.type !== "keyDown") return;
        const primaryMod = process.platform === "darwin"
          ? (input.meta && !input.control)
          : (input.control && !input.meta);
        if (!primaryMod || input.alt) return;
        const lowerKey = input.key.toLowerCase();
        if (lowerKey === "w" && !input.shift) {
          event.preventDefault();
          if (!window.isDestroyed()) window.close();
          return;
        }
        // Only intercept window command shortcuts for plugins that opted into the unified-v1 contract;
        // older plugins without onCommand keep legacy input dispatch untouched.
        if (!supportsCommandBridge) return;
        let command: "reload" | "toggle-settings" | "toggle-size-mode" | undefined;
        if (lowerKey === "r") {
          // Intercept both Cmd/Ctrl+R and Cmd/Ctrl+Shift+R (forceReload) so locked/unlocked windows
          // never hard-reload the outer plugin host document.
          command = "reload";
        } else if (input.key === "," && !input.shift) {
          command = "toggle-settings";
        } else if (lowerKey === "m" && input.shift) {
          command = "toggle-size-mode";
        }
        if (!command) return;
        // Always suppress default browser reload/menu dispatch for managed shortcuts, even when locked or repeating.
        event.preventDefault();
        if (input.isAutoRepeat) return;
        if (!manager.isActive(childId) || window.isDestroyed()) return;
        safeSend(window, prefix + "command", command);
      });
      window.webContents.on("render-process-gone", () => {
        if (!window.isDestroyed()) window.destroy();
      });

      return {
        id: childId,
        show: () => { if (!window.isDestroyed()) window.show(); },
        focus: () => { if (!window.isDestroyed()) window.focus(); },
        restore: () => { if (!window.isDestroyed()) window.restore(); },
        maximize: () => { if (!window.isDestroyed() && !window.isMaximized()) window.maximize(); },
        isMinimized: () => !window.isDestroyed() && window.isMinimized(),
        isFullScreen: () => !window.isDestroyed() && window.isFullScreen(),
        close: () => { if (!window.isDestroyed()) window.close(); },
        destroy: () => { if (!window.isDestroyed()) window.destroy(); },
        load: () => window.loadURL(url.href),
        setTitle: (nextTitle: string) => {
          if (!window.isDestroyed()) {
            window.setTitle(formatMiniAppTitle(nextTitle, resolveAppName()));
          }
        },
        setLayoutBounds: (bounds: MiniAppWindowBoundsRequest) => {
          if (window.isDestroyed()) return;
          if (bounds.maximized === true) {
            if (!window.isMaximized()) window.maximize();
            return;
          }
          if (bounds.maximized === false && window.isMaximized()) {
            window.unmaximize();
          }
          if (bounds.width !== undefined || bounds.height !== undefined) {
            const current = window.getNormalBounds();
            const area = screen.getDisplayMatching(current).workArea;
            const next = clampMiniAppWindowBounds(
              {
                width: bounds.width ?? current.width,
                height: bounds.height ?? current.height,
              },
              area,
              { anchorBounds: current, cascadeIndex: 0 },
            );
            window.setBounds(next);
          }
        },
        send: (event, value) => {
          safeSend(window, prefix + event, value);
        },
        on: (event: "closed", listener: () => void) => {
          window.on(event, listener);
        },
      };
    },
  });

  const trusted = (event: Electron.IpcMainInvokeEvent) =>
    event.senderFrame !== null
    && event.senderFrame === event.sender.mainFrame
    && sameOrigin(event.senderFrame.url);

  const mainSender = (event: Electron.IpcMainInvokeEvent) => {
    const main = options.main();
    return Boolean(main && !main.isDestroyed() && trusted(event) && event.sender.id === main.webContents.id);
  };

  const openerSender = (event: Electron.IpcMainInvokeEvent) =>
    mainSender(event) || (trusted(event) && options.conversationSender?.(event.sender.id) === true);

  const childSender = (event: Electron.IpcMainInvokeEvent) => {
    if (event.senderFrame === null || event.senderFrame !== event.sender.mainFrame || !childOrigins.has(event.sender.id)) {
      return false;
    }
    try {
      return new URL(event.senderFrame.url).origin === childOrigins.get(event.sender.id);
    } catch {
      return false;
    }
  };

  ipcMain.handle(prefix + "account", (event, account: unknown) => {
    if (!mainSender(event) || (account !== null && (typeof account !== "string" || account.length > 256))) {
      return false;
    }
    manager.setAccount(account as string | null);
    return true;
  });

  ipcMain.handle(prefix + "focus-existing", (event, accountKey: unknown, windowKey: unknown, expectedSessionId?: unknown) => {
    if (!openerSender(event)) return false;
    return manager.focusExisting(accountKey, windowKey, expectedSessionId);
  });

  ipcMain.handle(prefix + "open", async (event, value: unknown) => {
    if (!openerSender(event)) throw new Error("Untrusted miniapp opener");
    await manager.open(value);
    return true;
  });

  ipcMain.handle(prefix + "context", event => (
    childSender(event) ? manager.context(event.sender.id) ?? null : null
  ));

  ipcMain.handle(prefix + "active", event => (
    childSender(event) && manager.isActive(event.sender.id)
  ));

  ipcMain.handle(prefix + "visit-started", (event, value: unknown) => (
    childSender(event) && manager.registerVisit(event.sender.id, value)
  ));

  ipcMain.handle(prefix + "set-title", (event, title: unknown) => (
    childSender(event) && manager.setTitle(event.sender.id, title)
  ));

  ipcMain.handle(prefix + "set-bounds", (event, bounds: unknown) => (
    childSender(event) && manager.setLayoutBounds(event.sender.id, bounds)
  ));

  ipcMain.handle(prefix + "prefill-arko", (event, prompt: unknown) => (
    childSender(event) && manager.prefillArko(event.sender.id, prompt)
  ));

  ipcMain.handle(prefix + "close", event => {
    if (childSender(event)) manager.close(event.sender.id);
  });

  return manager;
}
