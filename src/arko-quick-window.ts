// PARITY_SPEC: docs/feature-parity/arko-desktop-floating-companion.md
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  Tray,
  type IpcMainInvokeEvent,
} from "electron";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { openExternalBrowser } from "./external-browser.js";
import { captureWindowLongScreenshot, probeWindowLongCapture } from "./arko-long-screenshot.js";

const PREFIX = "arkme-arko-float:";
const MAX_IMAGE_BASE64_BYTES = 25 * 1024 * 1024;
const DEFAULT_ACCELERATORS: readonly [string, string] =
  process.platform === "darwin"
    ? ["Option+Space", "CommandOrControl+Shift+A"]
    : ["Alt+Space", "Control+Shift+A"];

const PRIMARY_MODIFIER_TOKENS = new Set([
  "command",
  "cmd",
  "control",
  "ctrl",
  "commandorcontrol",
  "cmdorctrl",
  "alt",
  "option",
  "super",
  "meta",
  "altgr",
]);

const RESERVED_SINGLE_MOD_KEYS = new Set(["c", "v", "x", "a", "z", "q", "w", "h", "m", "n", "t", "r"]);

// Crisp 18x18 monochrome PNG sparkle icon for macOS/Windows/Linux Tray (avoids missing asset failures).
const TRAY_ICON_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABIAAAASCAYAAABWzo5XAAAAWElEQVR4nGNgGAWjYBQQA/4DMQMDwz8GBgYGZCAMhG4gQ1AaGBj+MxAKGBgYGDDxGRgYGBgYGLABUgwMDMwMDAz/kA0i1iBGBgYGJgaGfwz4Q8GgoB8AAHQACv1C47k4AAAAAElFTkSuQmCC";

export interface ArkoQuickShortcutSnapshot {
  accelerator: string;
  registered: boolean;
  defaultAccelerator: string;
  requested?: string;
  fellBack?: boolean;
}

export interface ArkoQuickWindowController {
  isActive(webContentsId: number): boolean;
  toggle(): Promise<void>;
  hide(): void;
  invalidate(): void;
  dispose(): void;
  shortcutSnapshot(): ArkoQuickShortcutSnapshot;
}

/**
 * Validates and normalizes an Electron globalShortcut accelerator:
 * - Requires at least one primary modifier (Cmd/Ctrl/Alt/Option/Meta; Shift alone is rejected)
 * - Rejects reserved single-modifier OS combos like CommandOrControl+C/V/Q/W
 */
export function normalizeArkoShortcutAccelerator(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || /[\r\n\0]/.test(trimmed)) return null;
  const parts = trimmed
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2) return null;

  const key = parts[parts.length - 1]!;
  const mods = parts.slice(0, -1).map((m) => m.toLowerCase());
  const primaryMods = mods.filter((m) => PRIMARY_MODIFIER_TOKENS.has(m));
  if (primaryMods.length === 0) return null;

  const hasAuxiliaryShift = mods.includes("shift");
  if (primaryMods.length === 1 && !hasAuxiliaryShift && RESERVED_SINGLE_MOD_KEYS.has(key.toLowerCase())) {
    return null;
  }

  return parts.join("+");
}

export function decodeValidatedPngBase64(raw: unknown): Buffer | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/^data:image\/png;base64,/i, "").trim();
  if (!cleaned || cleaned.length > MAX_IMAGE_BASE64_BYTES) return null;
  if (!/^[A-Za-z0-9+/=]+$/.test(cleaned)) return null;
  const buf = Buffer.from(cleaned, "base64");
  if (
    buf.length < 8 ||
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47
  ) {
    return null;
  }
  return buf;
}

export function isTrustedArkoFloatSender(
  senderFrameUrl: string | null | undefined,
  isMainFrame: boolean,
  expectedOrigin: string | null,
  senderId: number,
  isAllowedId: (id: number) => boolean,
): boolean {
  if (!isMainFrame || !senderFrameUrl || !expectedOrigin) return false;
  try {
    if (new URL(senderFrameUrl).origin !== expectedOrigin) return false;
  } catch {
    return false;
  }
  return isAllowedId(senderId);
}

export interface CaptureWindowCandidate {
  id: number;
  url: string;
  destroyed: boolean;
}

/**
 * Pure, testable target-window resolver enforcing strict allowlist + same-origin isolation.
 * Never falls back to arbitrary unverified BrowserWindow instances.
 */
export function resolveAuthorizedCaptureTarget<T extends CaptureWindowCandidate>(input: {
  senderWindow: T | null;
  quickWindowId: number | null;
  lastSourceWindowId: number | null;
  mainWindow: T | null;
  candidates: readonly T[];
  expectedOrigin: string | null;
  isAllowedWindow: (id: number) => boolean;
}): T | null {
  const isAuthorized = (win: T | null | undefined): win is T => {
    if (!win || win.destroyed) return false;
    if (input.quickWindowId !== null && win.id === input.quickWindowId) return false;
    if (!input.expectedOrigin) return false;
    try {
      if (new URL(win.url).origin !== input.expectedOrigin) return false;
    } catch {
      return false;
    }
    return input.isAllowedWindow(win.id);
  };

  if (input.senderWindow && input.senderWindow.id !== input.quickWindowId) {
    return isAuthorized(input.senderWindow) ? input.senderWindow : null;
  }

  if (input.lastSourceWindowId !== null) {
    const matched = input.candidates.find((w) => w.id === input.lastSourceWindowId);
    if (isAuthorized(matched)) return matched;
  }
  if (isAuthorized(input.mainWindow)) return input.mainWindow;
  return null;
}

export function authorizeArkoFloatAction(input: {
  trusted: boolean;
  blocked: boolean;
}): { ok: true } | { ok: false; code: "untrusted_sender" | "privacy_locked"; error: string } {
  if (!input.trusted) {
    return { ok: false, code: "untrusted_sender", error: "未授权的操作来源" };
  }
  if (input.blocked) {
    return {
      ok: false,
      code: "privacy_locked",
      error: "当前处于设备隐私锁保护状态，已拒绝该操作",
    };
  }
  return { ok: true };
}

export interface InstallArkoQuickWindowOptions {
  main(): BrowserWindow | null;
  origin(): string | null;
  preload(): string;
  isBlocked(): boolean;
  isAllowedWindow(webContentsId: number): boolean;
  onLog?(event: string, detail?: unknown): void;
}

export function installArkoQuickWindow(
  options: InstallArkoQuickWindowOptions,
): ArkoQuickWindowController {
  let quickWin: BrowserWindow | null = null;
  let quickWinId: number | null = null;
  let pendingQuickWindow: Promise<BrowserWindow | null> | null = null;
  let generation = 0;
  let toggleSeq = 0;
  let lastSourceWindowId: number | null = null;
  let tray: Tray | null = null;
  let activeAccelerator: string = DEFAULT_ACCELERATORS[0];
  let shortcutRegistered = false;
  let activeLongCapture: { captureId: string; controller: AbortController; promise: Promise<unknown> } | null = null;

  const shortcutFile = path.join(app.getPath("userData"), "arko-quick-shortcut.json");

  const readSavedShortcut = (): string | null => {
    try {
      const parsed = JSON.parse(readFileSync(shortcutFile, "utf8")) as { accelerator?: unknown };
      return normalizeArkoShortcutAccelerator(parsed.accelerator);
    } catch {
      return null;
    }
  };

  const persistShortcut = (accelerator: string): void => {
    try {
      writeFileSync(shortcutFile + ".tmp", JSON.stringify({ accelerator }));
      renameSync(shortcutFile + ".tmp", shortcutFile);
    } catch (error) {
      options.onLog?.("arko-quick-shortcut-save-failed", error);
    }
  };

  const sameOrigin = (rawUrl: string): boolean => {
    const origin = options.origin();
    if (!origin) return false;
    try {
      return new URL(rawUrl).origin === origin;
    } catch {
      return false;
    }
  };

  const isActive = (webContentsId: number): boolean =>
    quickWin !== null && !quickWin.isDestroyed() && quickWinId === webContentsId;

  const isTrustedEvent = (event: IpcMainInvokeEvent): boolean =>
    isTrustedArkoFloatSender(
      event.senderFrame?.url,
      event.senderFrame !== null && event.senderFrame === event.sender.mainFrame,
      options.origin(),
      event.sender.id,
      (id) => isActive(id) || options.isAllowedWindow(id),
    );

  const rebuildTrayMenu = (): void => {
    if (!tray) return;
    const shortcutHint = shortcutRegistered ? ` (${activeAccelerator})` : "";
    const menu = Menu.buildFromTemplate([
      {
        label: `唤起 Arko${shortcutHint}`,
        click: () => void toggle().catch((err) => options.onLog?.("arko-tray-toggle-failed", err)),
      },
      {
        label: "打开即我主窗口",
        click: () => {
          const main = options.main();
          if (main && !main.isDestroyed()) {
            if (main.isMinimized()) main.restore();
            main.show();
            main.focus();
          }
        },
      },
      { type: "separator" },
      {
        label: "退出即我",
        click: () => app.quit(),
      },
    ]);
    tray.setContextMenu(menu);
  };

  const positionNearCursor = (win: BrowserWindow): void => {
    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    const workArea = display.workArea;
    const [w = 460, h = 640] = win.getSize();
    const x = Math.round(workArea.x + (workArea.width - w) / 2);
    const y = Math.round(workArea.y + Math.max(40, (workArea.height - h) * 0.28));
    win.setPosition(x, y, false);
  };

  const ensureQuickWindow = async (): Promise<BrowserWindow | null> => {
    if (options.isBlocked()) return null;
    const main = options.main();
    if (!main || main.isDestroyed() || !sameOrigin(main.webContents.getURL())) {
      return null;
    }
    if (quickWin && !quickWin.isDestroyed() && pendingQuickWindow === null) {
      return quickWin;
    }
    if (pendingQuickWindow !== null) {
      return await pendingQuickWindow;
    }

    const startGen = generation;
    const task = (async (): Promise<BrowserWindow | null> => {
      const targetUrl = new URL(main.webContents.getURL());
      targetUrl.search = "?arkmeQuickArko=1";
      targetUrl.hash = "";

      const win = new BrowserWindow({
        width: 460,
        height: 640,
        minWidth: 380,
        minHeight: 460,
        show: false,
        title: "Arko 随身助手",
        frame: false,
        titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
        resizable: true,
        alwaysOnTop: true,
        skipTaskbar: true,
        backgroundColor: "#ffffff",
        autoHideMenuBar: true,
        webPreferences: {
          session: main.webContents.session,
          preload: options.preload(),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true,
        },
      });

      if (process.platform === "darwin") {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }
      win.setAlwaysOnTop(true, "floating");

      win.on("closed", () => {
        if (quickWin === win) {
          quickWin = null;
          quickWinId = null;
        }
      });
      win.webContents.on("render-process-gone", () => {
        if (quickWin === win) invalidate();
      });
      win.webContents.on("will-attach-webview", (event) => event.preventDefault());
      win.webContents.on("will-navigate", (event, destination) => {
        if (destination !== targetUrl.href) event.preventDefault();
      });
      win.webContents.on("will-redirect", (event) => event.preventDefault());
      win.webContents.setWindowOpenHandler(({ url: destination }) => {
        try {
          if (["https:", "http:"].includes(new URL(destination).protocol)) {
            void openExternalBrowser(win, destination);
          }
        } catch {
          // ignore invalid external url
        }
        return { action: "deny" };
      });

      quickWin = win;
      quickWinId = win.webContents.id;

      try {
        await win.loadURL(targetUrl.href);
        if (generation !== startGen || options.isBlocked() || win.isDestroyed()) {
          if (!win.isDestroyed()) win.destroy();
          if (quickWin === win) {
            quickWin = null;
            quickWinId = null;
          }
          return null;
        }
        return win;
      } catch (error) {
        options.onLog?.("arko-quick-window-load-failed", error);
        if (!win.isDestroyed()) win.destroy();
        if (quickWin === win) {
          quickWin = null;
          quickWinId = null;
        }
        return null;
      }
    })();

    pendingQuickWindow = task;
    try {
      return await task;
    } finally {
      if (pendingQuickWindow === task) {
        pendingQuickWindow = null;
      }
    }
  };

  const hide = (): void => {
    if (quickWin && !quickWin.isDestroyed()) {
      quickWin.hide();
    }
  };

  const toggle = async (): Promise<void> => {
    if (options.isBlocked()) {
      hide();
      return;
    }
    if (quickWin && !quickWin.isDestroyed() && pendingQuickWindow === null && quickWin.isVisible()) {
      quickWin.hide();
      return;
    }
    const focused = BrowserWindow.getFocusedWindow();
    if (
      focused &&
      !focused.isDestroyed() &&
      focused !== quickWin &&
      options.isAllowedWindow(focused.webContents.id) &&
      sameOrigin(focused.webContents.getURL())
    ) {
      lastSourceWindowId = focused.webContents.id;
    }
    const myToggleSeq = ++toggleSeq;
    const win = await ensureQuickWindow();
    if (!win || win.isDestroyed() || options.isBlocked() || myToggleSeq !== toggleSeq) return;
    positionNearCursor(win);
    win.show();
    win.focus();
    win.webContents.send(PREFIX + "shortcut-trigger");
  };

  const invalidate = (): void => {
    generation += 1;
    if (activeLongCapture) {
      activeLongCapture.controller.abort();
    }
    pendingQuickWindow = null;
    if (quickWin && !quickWin.isDestroyed()) {
      quickWin.destroy();
    }
    quickWin = null;
    quickWinId = null;
    lastSourceWindowId = null;
  };

  const registerShortcut = (preferred?: string | null): ArkoQuickShortcutSnapshot => {
    const prevAccelerator = activeAccelerator;
    const prevRegistered = shortcutRegistered;

    const tryRegister = (key: string): boolean => {
      try {
        return globalShortcut.register(key, () => {
          void toggle().catch((error) =>
            options.onLog?.("arko-quick-toggle-failed", error),
          );
        });
      } catch {
        return false;
      }
    };

    // If explicitly updating to a new key, try registering new key before unregistering old key
    if (preferred && preferred !== prevAccelerator) {
      if (tryRegister(preferred)) {
        if (prevRegistered) {
          try {
            globalShortcut.unregister(prevAccelerator);
          } catch {
            // ignore
          }
        }
        activeAccelerator = preferred;
        shortcutRegistered = true;
        rebuildTrayMenu();
        return {
          accelerator: activeAccelerator,
          registered: true,
          defaultAccelerator: DEFAULT_ACCELERATORS[0],
          requested: preferred,
          fellBack: false,
        };
      }
      // Requested key failed — preserve currently registered working shortcut!
      if (prevRegistered) {
        return {
          accelerator: activeAccelerator,
          registered: true,
          defaultAccelerator: DEFAULT_ACCELERATORS[0],
          requested: preferred,
          fellBack: true,
        };
      }
    }

    if (prevRegistered) {
      try {
        globalShortcut.unregister(prevAccelerator);
      } catch {
        // ignore
      }
      shortcutRegistered = false;
    }

    const candidates = preferred
      ? [preferred, ...DEFAULT_ACCELERATORS.filter((k) => k !== preferred)]
      : DEFAULT_ACCELERATORS;
    for (const candidate of candidates) {
      if (tryRegister(candidate)) {
        activeAccelerator = candidate;
        shortcutRegistered = true;
        rebuildTrayMenu();
        return {
          accelerator: activeAccelerator,
          registered: true,
          defaultAccelerator: DEFAULT_ACCELERATORS[0],
          ...(preferred ? { requested: preferred, fellBack: candidate !== preferred } : {}),
        };
      }
    }

    activeAccelerator = "";
    shortcutRegistered = false;
    rebuildTrayMenu();
    return {
      accelerator: "",
      registered: false,
      defaultAccelerator: DEFAULT_ACCELERATORS[0],
      ...(preferred ? { requested: preferred, fellBack: true } : {}),
    };
  };

  const installTray = (): void => {
    if (tray) return;
    try {
      const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
      if (process.platform === "darwin") {
        icon.setTemplateImage(true);
      }
      tray = new Tray(icon);
      tray.setToolTip("即我 · Arko 随身助手");
      rebuildTrayMenu();
      tray.on("click", () => {
        void toggle().catch((err) => options.onLog?.("arko-tray-toggle-failed", err));
      });
    } catch (error) {
      options.onLog?.("arko-tray-init-failed", error);
    }
  };

  // Register IPC handlers
  ipcMain.handle(PREFIX + "toggle", async (event) => {
    const auth = authorizeArkoFloatAction({
      trusted: isTrustedEvent(event),
      blocked: options.isBlocked(),
    });
    if (!auth.ok) return false;
    try {
      await toggle();
      return true;
    } catch (error) {
      options.onLog?.("arko-quick-toggle-ipc-failed", error);
      return false;
    }
  });

  ipcMain.handle(PREFIX + "hide", (event) => {
    if (!isTrustedEvent(event)) return false;
    hide();
    return true;
  });

  ipcMain.handle(PREFIX + "open-main-arko", (event) => {
    const auth = authorizeArkoFloatAction({
      trusted: isTrustedEvent(event),
      blocked: options.isBlocked(),
    });
    if (!auth.ok) return false;
    hide();
    const main = options.main();
    if (!main || main.isDestroyed()) return false;
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
    main.webContents.send(PREFIX + "focus-main-arko");
    return true;
  });

  ipcMain.handle(PREFIX + "shortcut-get", (event) => {
    if (!isTrustedEvent(event)) return null;
    return {
      accelerator: activeAccelerator,
      registered: shortcutRegistered,
      defaultAccelerator: DEFAULT_ACCELERATORS[0],
    };
  });

  ipcMain.handle(PREFIX + "shortcut-set", (event, rawKey: unknown) => {
    const auth = authorizeArkoFloatAction({
      trusted: isTrustedEvent(event),
      blocked: options.isBlocked(),
    });
    if (!auth.ok) throw new Error(auth.error);
    const normalized = normalizeArkoShortcutAccelerator(rawKey);
    if (!normalized) throw new Error("快捷键格式无效，请使用含修饰键且不冲突的组合键（如 Option+Space）");
    const snap = registerShortcut(normalized);
    if (snap.registered && !snap.fellBack) {
      persistShortcut(snap.accelerator);
    }
    return snap;
  });

  const resolveCaptureTarget = (event: IpcMainInvokeEvent) => {
    const allWindows = BrowserWindow.getAllWindows();
    const toCandidate = (w: BrowserWindow | null) =>
      w
        ? {
            win: w,
            id: w.webContents.id,
            url: w.isDestroyed() ? "" : w.webContents.getURL(),
            destroyed: w.isDestroyed(),
          }
        : null;

    const senderCandidate = toCandidate(BrowserWindow.fromWebContents(event.sender));
    const mainCandidate = toCandidate(options.main());
    const candidates = allWindows
      .map((w) => toCandidate(w))
      .filter((c): c is NonNullable<typeof c> => c !== null);

    return resolveAuthorizedCaptureTarget({
      senderWindow: senderCandidate,
      quickWindowId: quickWinId,
      lastSourceWindowId,
      mainWindow: mainCandidate,
      candidates,
      expectedOrigin: options.origin(),
      isAllowedWindow: options.isAllowedWindow,
    });
  };

  ipcMain.handle(PREFIX + "capture-page", async (event) => {
    const auth = authorizeArkoFloatAction({
      trusted: isTrustedEvent(event),
      blocked: options.isBlocked(),
    });
    if (!auth.ok) return auth;

    const captureGen = generation;
    const resolved = resolveCaptureTarget(event);
    if (!resolved) {
      return { ok: false, code: "no_target_window", error: "未找到已授权的可截取活动窗口" };
    }

    try {
      const image = await resolved.win.webContents.capturePage();
      // Re-verify privacy lock & account generation after async capture (eliminates TOCTOU)
      if (
        options.isBlocked() ||
        generation !== captureGen ||
        resolved.win.isDestroyed() ||
        !options.isAllowedWindow(resolved.win.webContents.id)
      ) {
        return {
          ok: false,
          code: "privacy_locked",
          error: "截屏期间账号或隐私锁状态已变化，已丢弃截图",
        };
      }
      const pngBuffer = image.toPNG();
      const size = image.getSize();
      const base64 = pngBuffer.toString("base64");
      return {
        ok: true,
        base64,
        dataUrl: `data:image/png;base64,${base64}`,
        width: size.width,
        height: size.height,
      };
    } catch (error) {
      return {
        ok: false,
        code: "capture_failed",
        error: error instanceof Error ? error.message : "窗口截图失败",
      };
    }
  });

  ipcMain.handle(PREFIX + "probe-long-page", async (event) => {
    const auth = authorizeArkoFloatAction({
      trusted: isTrustedEvent(event),
      blocked: options.isBlocked(),
    });
    if (!auth.ok) return { available: false, reason: auth.code };
    if (activeLongCapture) return { available: false, reason: "capture_busy" };

    const captureGen = generation;
    const resolved = resolveCaptureTarget(event);
    if (!resolved) {
      return { available: false, reason: "no_target_window" };
    }

    const result = await probeWindowLongCapture(resolved.win, options.origin());
    if (
      options.isBlocked() ||
      generation !== captureGen ||
      resolved.win.isDestroyed() ||
      !options.isAllowedWindow(resolved.win.webContents.id)
    ) {
      return { available: false, reason: "privacy_locked" };
    }
    return result;
  });

  ipcMain.handle(PREFIX + "capture-long-page", async (event, rawOptions?: unknown) => {
    const auth = authorizeArkoFloatAction({
      trusted: isTrustedEvent(event),
      blocked: options.isBlocked(),
    });
    if (!auth.ok) return auth;

    const captureGen = generation;
    const resolved = resolveCaptureTarget(event);
    if (!resolved) {
      return { ok: false, code: "no_target_window", error: "未找到已授权的可截取活动窗口" };
    }

    const opts = rawOptions && typeof rawOptions === "object" ? (rawOptions as Record<string, unknown>) : {};
    const captureId =
      typeof opts.captureId === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(opts.captureId.trim())
        ? opts.captureId.trim()
        : `long-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const maxScreens = typeof opts.maxScreens === "number" && Number.isFinite(opts.maxScreens) ? opts.maxScreens : undefined;

    while (activeLongCapture) {
      const prev = activeLongCapture;
      prev.controller.abort();
      await Promise.race([
        prev.promise.catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 2500)),
      ]);
      if (options.isBlocked() || generation !== captureGen || resolved.win.isDestroyed()) {
        return { ok: false, code: "cancelled", error: "已停止长图截取" };
      }
    }

    const controller = new AbortController();
    const taskPromise = captureWindowLongScreenshot({
      win: resolved.win,
      expectedOrigin: options.origin(),
      captureId,
      ...(maxScreens !== undefined ? { maxScreens } : {}),
      signal: controller.signal,
      isGuardValid: () =>
        !options.isBlocked() &&
        generation === captureGen &&
        !resolved.win.isDestroyed() &&
        options.isAllowedWindow(resolved.win.webContents.id),
      onProgress: (progress) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send(PREFIX + "long-capture-progress", progress);
        }
      },
    });
    const entry = { captureId, controller, promise: taskPromise };
    activeLongCapture = entry;
    try {
      return await taskPromise;
    } finally {
      if (activeLongCapture === entry) {
        activeLongCapture = null;
      }
    }
  });

  ipcMain.handle(PREFIX + "abort-long-page", (event, rawCaptureId?: unknown) => {
    if (!isTrustedEvent(event)) return { ok: false };
    const id = typeof rawCaptureId === "string" ? rawCaptureId.trim() : "";
    if (activeLongCapture && (!id || activeLongCapture.captureId === id)) {
      activeLongCapture.controller.abort();
    }
    return { ok: true };
  });

  ipcMain.handle(PREFIX + "copy-image", (event, rawPng: unknown) => {
    const auth = authorizeArkoFloatAction({
      trusted: isTrustedEvent(event),
      blocked: options.isBlocked(),
    });
    if (!auth.ok) return auth;
    const buf = decodeValidatedPngBase64(rawPng);
    if (!buf) return { ok: false, code: "invalid_image", error: "截图数据无效或超过大小限制" };
    try {
      clipboard.writeImage(nativeImage.createFromBuffer(buf));
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        code: "clipboard_failed",
        error: error instanceof Error ? error.message : "复制图片失败",
      };
    }
  });

  ipcMain.handle(PREFIX + "save-image", async (event, rawPng: unknown, suggestedName?: unknown) => {
    const auth = authorizeArkoFloatAction({
      trusted: isTrustedEvent(event),
      blocked: options.isBlocked(),
    });
    if (!auth.ok) return auth;
    const buf = decodeValidatedPngBase64(rawPng);
    if (!buf) return { ok: false, code: "invalid_image", error: "截图数据无效或超过大小限制" };
    const saveGen = generation;
    const owner = BrowserWindow.fromWebContents(event.sender) ?? options.main() ?? undefined;
    const safeName =
      typeof suggestedName === "string" && /^[A-Za-z0-9._-]{1,80}\.png$/i.test(suggestedName.trim())
        ? suggestedName.trim()
        : `arko-screenshot-${Date.now()}.png`;
    try {
      const result = owner
        ? await dialog.showSaveDialog(owner, {
            title: "保存 Arko 截图",
            defaultPath: path.join(app.getPath("pictures"), safeName),
            filters: [{ name: "PNG 图片", extensions: ["png"] }],
          })
        : await dialog.showSaveDialog({
            title: "保存 Arko 截图",
            defaultPath: path.join(app.getPath("pictures"), safeName),
            filters: [{ name: "PNG 图片", extensions: ["png"] }],
          });
      if (result.canceled || !result.filePath) {
        return { ok: false, cancelled: true };
      }
      if (options.isBlocked() || generation !== saveGen) {
        return {
          ok: false,
          code: "privacy_locked",
          error: "保存期间账号或隐私锁状态已变化，已取消写入",
        };
      }
      await writeFile(result.filePath, buf);
      return { ok: true, filePath: result.filePath };
    } catch (error) {
      return {
        ok: false,
        code: "save_failed",
        error: error instanceof Error ? error.message : "保存截图文件失败",
      };
    }
  });

  const bootstrap = () => {
    registerShortcut(readSavedShortcut());
    installTray();
  };
  if (app.isReady()) {
    bootstrap();
  } else {
    void app.whenReady().then(bootstrap);
  }

  const dispose = (): void => {
    if (shortcutRegistered && activeAccelerator) {
      try {
        globalShortcut.unregister(activeAccelerator);
      } catch {
        // ignore
      }
      shortcutRegistered = false;
    }
    invalidate();
    if (tray) {
      tray.destroy();
      tray = null;
    }
  };

  app.once("will-quit", dispose);

  return {
    isActive,
    toggle,
    hide,
    invalidate,
    dispose,
    shortcutSnapshot: () => ({
      accelerator: activeAccelerator,
      registered: shortcutRegistered,
      defaultAccelerator: DEFAULT_ACCELERATORS[0],
    }),
  };
}
