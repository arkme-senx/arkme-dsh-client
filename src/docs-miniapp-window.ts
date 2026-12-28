// PARITY_SPEC: docs/feature-parity/miniapp-desktop-window.md
// PARITY_SPEC: jotmo-docs/docs/feature-parity/web-docs-and-sheets-suite.md
import {
  BrowserWindow,
  Menu,
  WebContentsView,
  clipboard,
  ipcMain,
  nativeTheme,
  screen,
  session,
} from "electron";
import path from "node:path";
import { openExternalBrowser } from "./external-browser.js";
import {
  DOCS_MINIAPP_DEFAULT_HEIGHT,
  DOCS_MINIAPP_DEFAULT_WIDTH,
  DOCS_MINIAPP_MIN_HEIGHT,
  DOCS_MINIAPP_MIN_WIDTH,
  DOCS_MINIAPP_TOOLBAR_HEIGHT_PX,
  buildCleanDocsUrl,
  decideDocsNavigation,
  docsPartitionForAccount,
  isAllowedDocsOnlineOrigin,
  sanitizeDocsReturnPath,
} from "./docs-miniapp-policy.js";
import {
  resolveMiniAppTitleBarOverlay,
  resolveMiniAppWindowChrome,
  type MiniAppWindowOpenGuardResult,
} from "./miniapp-windows.js";

const PREFIX = "arkme-docs-miniapp:";

export interface DocsMiniAppOpenRequest {
  accountKey: string;
  startUrl: string;
  returnPath?: string;
  title?: string;
}

export interface DocsMiniAppWindowController {
  isOpen(): boolean;
  isActive(webContentsId: number): boolean;
  setAccount(accountKey: string | null): void;
  closeAll(): void;
}

interface PendingBridgeRequest {
  timer: ReturnType<typeof setTimeout>;
  resolve: (data: Record<string, unknown> | null) => void;
}

export function installDocsMiniAppWindowIpc(options: {
  main(): BrowserWindow | null;
  origin(): string | null;
  allowTestOrigin(): boolean;
  docsPreload(): string;
  toolbarPreload(): string;
  toolbarHtmlPath(): string;
  appName?: () => string;
  conversationSender?(id: number): boolean;
  canOpen?(): MiniAppWindowOpenGuardResult;
}): DocsMiniAppWindowController {
  let activeWindow: BrowserWindow | null = null;
  let activeContentView: WebContentsView | null = null;
  let activeAccountKey: string | null = null;
  let activePartition: string | null = null;
  let activeDocsOrigin = "https://docs.jotmo.cc";
  const pendingBridge = new Map<string, PendingBridgeRequest>();
  const pendingPartitionClears = new Map<string, Promise<void>>();
  const configuredPartitions = new WeakSet<Electron.Session>();
  let openChain: Promise<unknown> = Promise.resolve();
  let bridgeSeq = 0;

  const ALLOWED_DOCS_PERMISSIONS = new Set([
    "clipboard-sanitized-write",
    "clipboard-read",
    "fullscreen",
  ]);

  const configureDocsSessionPermissions = (docsSession: Electron.Session): void => {
    if (configuredPartitions.has(docsSession)) return;
    configuredPartitions.add(docsSession);
    docsSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
      if (!ALLOWED_DOCS_PERMISSIONS.has(permission)) return false;
      return isAllowedDocsOnlineOrigin(requestingOrigin, options.allowTestOrigin());
    });
    docsSession.setPermissionRequestHandler((wc, permission, callback) => {
      if (!ALLOWED_DOCS_PERMISSIONS.has(permission)) {
        callback(false);
        return;
      }
      callback(isAllowedDocsOnlineOrigin(wc.getURL(), options.allowTestOrigin()));
    });
  };

  const isAuthorizedSender = (senderId: number, senderUrl: string): boolean => {
    const main = options.main();
    if (!main || main.isDestroyed()) return false;
    const expectedOrigin = options.origin();
    try {
      if (!expectedOrigin || new URL(senderUrl).origin !== expectedOrigin) return false;
    } catch {
      return false;
    }
    return senderId === main.webContents.id || options.conversationSender?.(senderId) === true;
  };

  const syncContentBounds = (): void => {
    if (!activeWindow || activeWindow.isDestroyed() || !activeContentView) return;
    const size = activeWindow.getContentSize();
    const width = size[0] ?? DOCS_MINIAPP_DEFAULT_WIDTH;
    const height = size[1] ?? DOCS_MINIAPP_DEFAULT_HEIGHT;
    activeContentView.setBounds({
      x: 0,
      y: DOCS_MINIAPP_TOOLBAR_HEIGHT_PX,
      width: Math.max(1, width),
      height: Math.max(1, height - DOCS_MINIAPP_TOOLBAR_HEIGHT_PX),
    });
  };

  const sendToolbarState = (patch: {
    title?: string;
    leftInsetPx?: number;
    rightInsetPx?: number;
    toast?: string;
  }): void => {
    if (!activeWindow || activeWindow.isDestroyed() || activeWindow.webContents.isDestroyed()) return;
    try {
      activeWindow.webContents.send(PREFIX + "toolbar-state", patch);
    } catch {}
  };

  const rejectAllPendingBridge = (): void => {
    for (const [id, entry] of pendingBridge) {
      clearTimeout(entry.timer);
      entry.resolve(null);
      pendingBridge.delete(id);
    }
  };

  const invokeDocsBridge = async (
    method: "web.docs.getBrowserHandoffTarget" | "web.docs.navigate",
    params: Record<string, unknown>,
    timeoutMs = 1800
  ): Promise<Record<string, unknown> | null> => {
    if (!activeContentView || activeContentView.webContents.isDestroyed()) return null;
    const currentUrl = activeContentView.webContents.getURL();
    if (!isAllowedDocsOnlineOrigin(currentUrl, options.allowTestOrigin())) return null;
    const reqId = `dsh-docs-${Date.now()}-${++bridgeSeq}`;
    const envelopeJson = JSON.stringify({
      v: 1,
      id: reqId,
      type: "request",
      source: "host",
      method,
      params,
    });
    return await new Promise<Record<string, unknown> | null>((resolve) => {
      const timer = setTimeout(() => {
        pendingBridge.delete(reqId);
        resolve(null);
      }, timeoutMs);
      pendingBridge.set(reqId, { timer, resolve });
      const script = `(function(){try{var b=window.__jotmoAppBridge||window.JotmoBridge;if(!b||typeof b.__receive!=='function')return false;b.__receive(${JSON.stringify(envelopeJson)});return true;}catch(_){return false;}})();`;
      void activeContentView!.webContents
        .executeJavaScript(script, true)
        .then((dispatched) => {
          if (dispatched !== true) {
            const pending = pendingBridge.get(reqId);
            if (pending) {
              clearTimeout(pending.timer);
              pendingBridge.delete(reqId);
              pending.resolve(null);
            }
          }
        })
        .catch(() => {
          const pending = pendingBridge.get(reqId);
          if (pending) {
            clearTimeout(pending.timer);
            pendingBridge.delete(reqId);
            pending.resolve(null);
          }
        });
    });
  };

  const resolveCurrentReturnPath = async (releaseSheetLease: boolean): Promise<{ path: string; dirty: boolean }> => {
    let fallbackPath = "/";
    if (activeContentView && !activeContentView.webContents.isDestroyed()) {
      const urlStr = activeContentView.webContents.getURL();
      if (isAllowedDocsOnlineOrigin(urlStr, options.allowTestOrigin())) {
        try {
          const parsed = new URL(urlStr);
          activeDocsOrigin = parsed.origin;
          fallbackPath = sanitizeDocsReturnPath(`${parsed.pathname}${parsed.search}`);
        } catch {}
      }
    }
    const bridgeData = await invokeDocsBridge("web.docs.getBrowserHandoffTarget", {
      releaseSheetLease,
    });
    if (bridgeData && typeof bridgeData.path === "string") {
      return {
        path: sanitizeDocsReturnPath(bridgeData.path),
        dirty: bridgeData.dirty === true,
      };
    }
    return { path: fallbackPath, dirty: false };
  };

  const openCurrentInExternalBrowser = async (): Promise<void> => {
    const target = await resolveCurrentReturnPath(true);
    if (target.dirty) {
      sendToolbarState({ toast: "检测到未保存改动，正在浏览器打开最新已保存版本" });
    }
    const main = options.main();
    if (main && !main.isDestroyed() && !main.webContents.isDestroyed()) {
      try {
        main.webContents.send(PREFIX + "open-in-browser", {
          accountKey: activeAccountKey,
          path: target.path,
        });
        return;
      } catch {}
    }
    const cleanUrl = buildCleanDocsUrl(activeDocsOrigin, target.path);
    const owner = activeWindow && !activeWindow.isDestroyed() ? activeWindow : options.main();
    if (owner && !owner.isDestroyed()) {
      await openExternalBrowser(owner, cleanUrl).catch(() => {});
    }
  };

  const copyCurrentCleanLink = async (): Promise<void> => {
    const target = await resolveCurrentReturnPath(false);
    const cleanUrl = buildCleanDocsUrl(activeDocsOrigin, target.path);
    clipboard.writeText(cleanUrl);
    sendToolbarState({ toast: "链接已复制" });
  };

  const destroyWindow = (clearPartition: boolean): void => {
    rejectAllPendingBridge();
    const partitionToClear = clearPartition ? activePartition : null;
    if (activeContentView) {
      try {
        if (activeWindow && !activeWindow.isDestroyed()) {
          activeWindow.contentView.removeChildView(activeContentView);
        }
        if (!activeContentView.webContents.isDestroyed()) {
          activeContentView.webContents.close();
        }
      } catch {}
      activeContentView = null;
    }
    if (activeWindow) {
      const win = activeWindow;
      activeWindow = null;
      if (!win.isDestroyed()) {
        try {
          win.destroy();
        } catch {}
      }
    }
    if (partitionToClear) {
      activePartition = null;
      try {
        const clearPromise = session
          .fromPartition(partitionToClear)
          .clearStorageData()
          .catch(() => {})
          .finally(() => {
            if (pendingPartitionClears.get(partitionToClear) === clearPromise) {
              pendingPartitionClears.delete(partitionToClear);
            }
          });
        pendingPartitionClears.set(partitionToClear, clearPromise);
      } catch {}
    }
  };

  ipcMain.on(PREFIX + "bridge-reply", (event, payload: unknown) => {
    if (!activeContentView || event.sender.id !== activeContentView.webContents.id) return;
    if (!payload || typeof payload !== "object") return;
    const obj = payload as { id?: unknown; result?: { ok?: unknown; data?: unknown } | null };
    if (typeof obj.id !== "string") return;
    const pending = pendingBridge.get(obj.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingBridge.delete(obj.id);
    const data =
      obj.result && obj.result.ok === true && obj.result.data && typeof obj.result.data === "object"
        ? (obj.result.data as Record<string, unknown>)
        : null;
    pending.resolve(data);
  });

  ipcMain.handle(PREFIX + "toolbar-action", async (event, payload: unknown) => {
    if (!activeWindow || activeWindow.isDestroyed() || event.sender.id !== activeWindow.webContents.id) {
      return { ok: false };
    }
    const req = (payload && typeof payload === "object" ? payload : {}) as {
      action?: string;
      anchor?: { x?: number; y?: number };
    };
    if (req.action === "refresh") {
      if (activeContentView && !activeContentView.webContents.isDestroyed()) {
        activeContentView.webContents.reload();
      }
      return { ok: true };
    }
    if (req.action === "open-in-browser") {
      await openCurrentInExternalBrowser();
      return { ok: true };
    }
    if (req.action === "copy-link") {
      await copyCurrentCleanLink();
      return { ok: true };
    }
    if (req.action === "more-menu") {
      const menu = Menu.buildFromTemplate([
        {
          label: "在浏览器中打开",
          click: () => {
            void openCurrentInExternalBrowser();
          },
        },
        {
          label: "复制当前文档链接",
          click: () => {
            void copyCurrentCleanLink();
          },
        },
        { type: "separator" },
        {
          label: "刷新页面",
          click: () => {
            if (activeContentView && !activeContentView.webContents.isDestroyed()) {
              activeContentView.webContents.reload();
            }
          },
        },
      ]);
      const popupOpts: Electron.PopupOptions = { window: activeWindow };
      if (typeof req.anchor?.x === "number" && typeof req.anchor?.y === "number") {
        popupOpts.x = Math.max(0, Math.round(req.anchor.x));
        popupOpts.y = Math.max(0, Math.round(req.anchor.y));
      }
      menu.popup(popupOpts);
      return { ok: true };
    }
    return { ok: false };
  });

  const performOpen = async (rawTarget: unknown): Promise<{ ok: boolean; reused: boolean }> => {
    const guard = options.canOpen?.();
    if (guard && !guard.ok) {
      throw new Error(guard.reason);
    }
    const req = (rawTarget && typeof rawTarget === "object" ? rawTarget : {}) as Partial<DocsMiniAppOpenRequest>;
    const accountKey = typeof req.accountKey === "string" ? req.accountKey.trim() : "";
    const startUrl = typeof req.startUrl === "string" ? req.startUrl.trim() : "";
    const returnPath = sanitizeDocsReturnPath(req.returnPath);
    const title = typeof req.title === "string" && req.title.trim() ? req.title.trim() : "即我文档";

    if (!accountKey || !startUrl) {
      throw new Error("缺少即我文档启动参数");
    }
    if (!isAllowedDocsOnlineOrigin(startUrl, options.allowTestOrigin())) {
      throw new Error("即我文档在线运行器仅允许官方受信任域名");
    }
    const parsedStart = new URL(startUrl);
    activeDocsOrigin = parsedStart.origin;

    // Account mismatch: destroy & clear previous account partition before opening.
    if (activeAccountKey !== null && activeAccountKey !== accountKey) {
      destroyWindow(true);
    }
    activeAccountKey = accountKey;

    // Singleton reuse: capture local references before awaiting JS bridge so an account switch
    // or window teardown mid-await can NEVER load a stale URL into a newly created window.
    const existingWin = activeWindow;
    const existingView = activeContentView;
    if (existingWin && !existingWin.isDestroyed() && existingView && !existingView.webContents.isDestroyed()) {
      if (existingWin.isMinimized()) existingWin.restore();
      existingWin.show();
      existingWin.focus();
      const navResult = await invokeDocsBridge("web.docs.navigate", { path: returnPath });
      if (
        activeWindow !== existingWin ||
        activeContentView !== existingView ||
        activeAccountKey !== accountKey ||
        existingWin.isDestroyed() ||
        existingView.webContents.isDestroyed()
      ) {
        return { ok: false, reused: false };
      }
      if (navResult?.navigated !== true) {
        await existingView.webContents.loadURL(startUrl);
      }
      return { ok: true, reused: true };
    }

    const partition = docsPartitionForAccount(accountKey);
    const pendingClear = pendingPartitionClears.get(partition);
    if (pendingClear) {
      await pendingClear;
      if (activeAccountKey !== accountKey) {
        return { ok: false, reused: false };
      }
    }

    const main = options.main();
    const anchorBounds = main && !main.isDestroyed() ? main.getBounds() : undefined;
    const workArea = anchorBounds
      ? screen.getDisplayMatching(anchorBounds).workArea
      : screen.getPrimaryDisplay().workArea;
    const width = Math.min(DOCS_MINIAPP_DEFAULT_WIDTH, Math.max(DOCS_MINIAPP_MIN_WIDTH, workArea.width - 48));
    const height = Math.min(DOCS_MINIAPP_DEFAULT_HEIGHT, Math.max(DOCS_MINIAPP_MIN_HEIGHT, workArea.height - 48));
    const x = Math.round(workArea.x + (workArea.width - width) / 2);
    const y = Math.round(workArea.y + (workArea.height - height) / 2);

    const resolvedChrome = resolveMiniAppWindowChrome("unified-v1", process.platform);
    const chromeOptions: Partial<Electron.BrowserWindowConstructorOptions> =
      resolvedChrome.mode === "unified-mac"
        ? { frame: true, titleBarStyle: "hidden", trafficLightPosition: { x: 12, y: 12 } }
        : resolvedChrome.mode === "unified-win"
          ? {
              frame: true,
              titleBarStyle: "hidden",
              titleBarOverlay: resolveMiniAppTitleBarOverlay(nativeTheme.shouldUseDarkColors),
            }
          : { frame: true, titleBarStyle: "default" };

    const appTitle = options.appName?.() ? `${title} · ${options.appName()}` : title;
    const win = new BrowserWindow({
      x,
      y,
      width,
      height,
      minWidth: Math.min(DOCS_MINIAPP_MIN_WIDTH, workArea.width),
      minHeight: Math.min(DOCS_MINIAPP_MIN_HEIGHT, workArea.height),
      title: appTitle,
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#17191d" : "#ffffff",
      autoHideMenuBar: true,
      ...chromeOptions,
      webPreferences: {
        preload: options.toolbarPreload(),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    });

    activePartition = partition;
    const docsSession = session.fromPartition(partition);
    configureDocsSessionPermissions(docsSession);
    const contentView = new WebContentsView({
      webPreferences: {
        session: docsSession,
        preload: options.docsPreload(),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    });

    activeWindow = win;
    activeContentView = contentView;
    win.contentView.addChildView(contentView);
    syncContentBounds();

    const handleNavigationGuard = (event: Electron.Event, targetUrl: string): void => {
      const decision = decideDocsNavigation(targetUrl, {
        allowTestOrigin: options.allowTestOrigin(),
        loopbackOrigin: options.origin(),
      });
      if (decision === "allow") return;
      event.preventDefault();
      if (decision === "external") {
        void openExternalBrowser(win, targetUrl).catch(() => {});
      }
    };

    contentView.webContents.on("will-navigate", handleNavigationGuard);
    contentView.webContents.on("will-redirect", handleNavigationGuard);
    const syncActiveDocsOrigin = (_ev: Electron.Event, url: string): void => {
      if (isAllowedDocsOnlineOrigin(url, options.allowTestOrigin())) {
        try {
          activeDocsOrigin = new URL(url).origin;
        } catch {}
      }
    };
    contentView.webContents.on("did-navigate", syncActiveDocsOrigin);
    contentView.webContents.on("did-navigate-in-page", syncActiveDocsOrigin);
    contentView.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
      const decision = decideDocsNavigation(targetUrl, {
        allowTestOrigin: options.allowTestOrigin(),
        loopbackOrigin: options.origin(),
      });
      if (decision === "allow" && isAllowedDocsOnlineOrigin(targetUrl, options.allowTestOrigin())) {
        void contentView.webContents.loadURL(targetUrl).catch(() => {});
        return { action: "deny" };
      }
      if (decision === "external") {
        void openExternalBrowser(win, targetUrl).catch(() => {});
      }
      return { action: "deny" };
    });

    contentView.webContents.on("page-title-updated", (_ev, pageTitle) => {
      const clean = pageTitle.trim();
      if (!clean) return;
      if (!win.isDestroyed()) {
        win.setTitle(options.appName?.() ? `${clean} · ${options.appName()}` : clean);
      }
      sendToolbarState({ title: clean });
    });

    win.on("resize", syncContentBounds);
    win.on("enter-full-screen", () => {
      sendToolbarState({ leftInsetPx: 0 });
      syncContentBounds();
    });
    win.on("leave-full-screen", () => {
      sendToolbarState({
        leftInsetPx: resolvedChrome.mode === "unified-mac" ? resolvedChrome.trafficLightInsetPx ?? 76 : 0,
      });
      syncContentBounds();
    });
    win.on("closed", () => {
      rejectAllPendingBridge();
      try {
        if (!contentView.webContents.isDestroyed()) {
          contentView.webContents.close();
        }
      } catch {}
      if (activeWindow === win) {
        activeWindow = null;
        activeContentView = null;
      }
    });

    try {
      await win.loadFile(options.toolbarHtmlPath());
      if (activeWindow !== win || win.isDestroyed() || contentView.webContents.isDestroyed()) {
        return { ok: false, reused: false };
      }
      sendToolbarState({
        title,
        leftInsetPx: resolvedChrome.mode === "unified-mac" ? resolvedChrome.trafficLightInsetPx ?? 76 : 0,
        rightInsetPx: resolvedChrome.mode === "unified-win" ? 138 : 0,
      });
      await contentView.webContents.loadURL(startUrl);
      return { ok: true, reused: false };
    } catch (err) {
      if (activeWindow === win) {
        destroyWindow(false);
      } else {
        try {
          if (!contentView.webContents.isDestroyed()) contentView.webContents.close();
        } catch {}
        if (!win.isDestroyed()) win.destroy();
      }
      throw err;
    }
  };

  ipcMain.handle(PREFIX + "open", (event, rawTarget: unknown) => {
    if (!isAuthorizedSender(event.sender.id, event.sender.getURL())) {
      return Promise.reject(new Error("未授权的窗口来源"));
    }
    const next = openChain.then(
      () => performOpen(rawTarget),
      () => performOpen(rawTarget)
    );
    openChain = next.catch(() => {});
    return next;
  });

  ipcMain.handle(PREFIX + "close", (event) => {
    if (!isAuthorizedSender(event.sender.id, event.sender.getURL())) return { ok: false };
    destroyWindow(false);
    return { ok: true };
  });

  return {
    isOpen: () => activeWindow !== null && !activeWindow.isDestroyed(),
    isActive: (webContentsId: number) =>
      (activeWindow !== null && !activeWindow.isDestroyed() && activeWindow.webContents.id === webContentsId) ||
      (activeContentView !== null && !activeContentView.webContents.isDestroyed() && activeContentView.webContents.id === webContentsId),
    setAccount: (nextAccountKey: string | null) => {
      const clean = nextAccountKey?.trim() || null;
      if (clean !== activeAccountKey) {
        destroyWindow(true);
        activeAccountKey = clean;
      }
    },
    closeAll: () => {
      destroyWindow(false);
    },
  };
}

export function resolveDocsMiniAppAssetPaths(
  moduleDirectory: string,
  isPackaged = false,
  resourcesPath = ""
): { docsPreload: string; toolbarPreload: string; toolbarHtmlPath: string } {
  const unpackedDist = isPackaged
    ? path.join(resourcesPath, "app.asar.unpacked", "dist")
    : moduleDirectory;
  return {
    docsPreload: path.join(unpackedDist, "docs-miniapp-preload.cjs"),
    toolbarPreload: path.join(unpackedDist, "docs-toolbar-preload.cjs"),
    toolbarHtmlPath: path.join(moduleDirectory, "ui", "docs-topbar.html"),
  };
}
