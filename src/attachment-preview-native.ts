// PARITY_SPEC: docs/feature-parity/desktop-image-preview-window.md
import { BrowserWindow, ipcMain, screen } from "electron";
import { openExternalBrowser } from "./external-browser.js";
import {
  acceptsPreviewPopup,
  clampBoundsToArea,
  parsePreviewFitRequest,
  parsePreviewPopupFeatures,
  previewMinSize,
  resolveFitPreviewBounds,
  resolveInitialPreviewBounds,
  type AttachmentPreviewWindowKind,
  type PreviewBounds,
} from "./attachment-preview-window.js";

const PROGRAMMATIC_RESIZE_GUARD_MS = 650;
const BOUNDS_TOLERANCE_PX = 8;

function boundsNearlyEqual(left: PreviewBounds, right: PreviewBounds, tolerance = BOUNDS_TOLERANCE_PX): boolean {
  return Math.abs(left.width - right.width) <= tolerance
    && Math.abs(left.height - right.height) <= tolerance
    && Math.abs(left.x - right.x) <= tolerance
    && Math.abs(left.y - right.y) <= tolerance;
}

/** One restricted, nonmodal DOM child per opener. The opener owns all account/media state. */
export function installAttachmentPreviewNative(main: BrowserWindow, origin: () => string | null) {
  let child: BrowserWindow | undefined;
  const savedBoundsByKind: Partial<Record<AttachmentPreviewWindowKind, Electron.Rectangle>> = {};
  let currentKind: AttachmentPreviewWindowKind = "document";
  let userResizedForSession = false;
  let lastFitGeneration = -1;
  let programmaticInFlight = false;
  let programmaticTargets: PreviewBounds[] = [];
  let programmaticUntil = 0;
  let maximizeTransitionUntil = 0;
  let pendingInitialBounds: PreviewBounds | null = null;

  const clearProgrammatic = () => {
    programmaticTargets = [];
    programmaticUntil = 0;
  };

  const registerProgrammaticTargets = (targets: PreviewBounds[]) => {
    programmaticTargets = targets;
    programmaticUntil = Date.now() + PROGRAMMATIC_RESIZE_GUARD_MS;
  };

  const isProgrammaticMatch = (actual: PreviewBounds): boolean => {
    if (programmaticInFlight) return true;
    if (Date.now() <= maximizeTransitionUntil) return true;
    if (programmaticTargets.length === 0) return false;
    if (Date.now() > programmaticUntil) {
      clearProgrammatic();
      return false;
    }
    return programmaticTargets.some(target => boundsNearlyEqual(actual, target));
  };

  const applyProgrammaticBounds = (window: BrowserWindow, bounds: PreviewBounds, minWidth: number, minHeight: number) => {
    if (window.isDestroyed() || window.isMaximized() || window.isFullScreen()) return;
    const current = window.getNormalBounds();
    const minClamped: PreviewBounds = {
      ...current,
      width: Math.max(current.width, minWidth),
      height: Math.max(current.height, minHeight),
    };
    const growing = bounds.width > current.width || bounds.height > current.height;
    registerProgrammaticTargets([minClamped, bounds]);
    programmaticInFlight = true;
    try {
      if (growing) {
        // Apply larger bounds before raising minimum size so OS min-size clamp
        // does not synthesize an unrelated intermediate resize event.
        window.setBounds(bounds, false);
        window.setMinimumSize(minWidth, minHeight);
      } else {
        window.setMinimumSize(minWidth, minHeight);
        window.setBounds(bounds, false);
      }
    } finally {
      programmaticInFlight = false;
    }
  };

  const applyProgrammaticMinSize = (window: BrowserWindow, minWidth: number, minHeight: number) => {
    if (window.isDestroyed() || window.isMaximized() || window.isFullScreen()) return;
    const current = window.getNormalBounds();
    const minClamped: PreviewBounds = {
      ...current,
      width: Math.max(current.width, minWidth),
      height: Math.max(current.height, minHeight),
    };
    registerProgrammaticTargets([current, minClamped]);
    programmaticInFlight = true;
    try {
      window.setMinimumSize(minWidth, minHeight);
    } finally {
      programmaticInFlight = false;
    }
  };

  const close = () => {
    if (child && !child.isDestroyed()) child.destroy();
    child = undefined;
    userResizedForSession = false;
    lastFitGeneration = -1;
    pendingInitialBounds = null;
    maximizeTransitionUntil = 0;
    clearProgrammatic();
  };

  const focus = () => {
    if (!child || child.isDestroyed()) return;
    const outer = child.getNormalBounds();
    const area = screen.getDisplayMatching(outer).workArea;
    const min = previewMinSize(currentKind, area);
    if (!child.isMaximized() && !child.isFullScreen()) {
      const clamped = clampBoundsToArea(outer, area, min.width, min.height);
      if (!boundsNearlyEqual(outer, clamped, 2)) {
        applyProgrammaticBounds(child, clamped, min.width, min.height);
      }
    }
    if (child.isMinimized()) child.restore();
    child.show();
    child.focus();
  };

  const revealOpener = () => {
    if (main.isDestroyed()) return;
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
  };

  const fit = (payload: unknown) => {
    if (!child || child.isDestroyed()) return;
    const parsed = parsePreviewFitRequest(payload);
    if (!parsed) return;
    if (parsed.generation !== undefined) {
      if (parsed.generation < lastFitGeneration) return;
      lastFitGeneration = parsed.generation;
    }
    const nextKind: AttachmentPreviewWindowKind = parsed.kind ?? currentKind;
    const kindChanged = nextKind !== currentKind;
    if (kindChanged) {
      currentKind = nextKind;
      userResizedForSession = false;
      child.setBackgroundColor(nextKind === "image" ? "#141518" : "#ffffff");
    }
    if (userResizedForSession && !parsed.force) return;
    if (nextKind !== "image" && !kindChanged && !parsed.force) return;
    if (child.isMaximized() || child.isFullScreen()) return;

    const outer = child.getNormalBounds();
    const content = child.getContentBounds();
    const frameDelta = {
      width: Math.max(0, outer.width - content.width),
      height: Math.max(0, outer.height - content.height),
    };
    const area = screen.getDisplayMatching(outer).workArea;
    const { bounds, minWidth, minHeight } = resolveFitPreviewBounds({
      request: { ...parsed, kind: nextKind },
      currentBounds: outer,
      frameDelta,
      area,
      ...(savedBoundsByKind[nextKind] !== undefined ? { savedForKind: savedBoundsByKind[nextKind] } : {}),
    });
    if (boundsNearlyEqual(outer, bounds, 2)) {
      applyProgrammaticMinSize(child, minWidth, minHeight);
      return;
    }
    applyProgrammaticBounds(child, bounds, minWidth, minHeight);
  };

  const request = (event: Electron.IpcMainEvent, action: unknown, payload?: unknown) => {
    if (event.sender !== main.webContents || event.senderFrame !== main.webContents.mainFrame) return;
    if (action === "close") close();
    else if (action === "focus") focus();
    else if (action === "reveal-opener") revealOpener();
    else if (action === "fit") fit(payload);
  };

  ipcMain.on("arkme-attachment-preview", request);
  main.webContents.on("did-create-window", (window, details) => {
    if (!acceptsPreviewPopup(details.url, details.frameName, main.webContents.getURL(), origin())) return;
    if (child && !child.isDestroyed()) child.destroy();
    child = window;
    if (pendingInitialBounds !== null) {
      registerProgrammaticTargets([pendingInitialBounds]);
      pendingInitialBounds = null;
    }
    window.setMenu(null);
    window.webContents.on("will-navigate", event => event.preventDefault());
    window.webContents.on("will-redirect", event => event.preventDefault());
    window.webContents.on("will-attach-webview", event => event.preventDefault());
    window.webContents.setWindowOpenHandler(({ url }) => {
      try { if (["http:", "https:"].includes(new URL(url).protocol)) void openExternalBrowser(window, url); } catch {}
      return { action: "deny" };
    });
    window.webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.key.toLowerCase() === "w" && (process.platform === "darwin" ? input.meta : input.control)) {
        event.preventDefault(); window.close();
      }
    });
    window.on("will-resize", () => {
      userResizedForSession = true;
      clearProgrammatic();
    });
    const markMaximizeTransition = () => {
      maximizeTransitionUntil = Date.now() + PROGRAMMATIC_RESIZE_GUARD_MS;
    };
    window.on("maximize", markMaximizeTransition);
    window.on("unmaximize", markMaximizeTransition);
    const rememberMove = () => {
      if (window.isDestroyed() || window.isMinimized() || window.isMaximized() || window.isFullScreen()) return;
      const actual = window.getNormalBounds();
      if (isProgrammaticMatch(actual)) return;
      savedBoundsByKind[currentKind] = actual;
    };
    const rememberResize = () => {
      if (window.isDestroyed() || window.isMinimized() || window.isMaximized() || window.isFullScreen()) return;
      const actual = window.getNormalBounds();
      if (isProgrammaticMatch(actual)) return;
      userResizedForSession = true;
      savedBoundsByKind[currentKind] = actual;
    };
    const rememberClose = () => {
      if (window.isDestroyed() || window.isMinimized() || window.isMaximized() || window.isFullScreen()) return;
      if (!userResizedForSession && currentKind === "image") return;
      const actual = window.getNormalBounds();
      if (isProgrammaticMatch(actual)) return;
      savedBoundsByKind[currentKind] = actual;
    };
    window.on("move", rememberMove);
    window.on("resize", rememberResize);
    window.on("close", rememberClose);
    window.on("closed", () => {
      if (child === window) {
        child = undefined;
        userResizedForSession = false;
        lastFitGeneration = -1;
        maximizeTransitionUntil = 0;
        clearProgrammatic();
      }
    });
    window.webContents.on("render-process-gone", close);
  });
  main.webContents.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) close(); });
  main.webContents.on("render-process-gone", close);
  main.on("closed", () => { close(); ipcMain.removeListener("arkme-attachment-preview", request); });

  return {
    handle(details: { url: string; frameName: string; features?: string }): Electron.WindowOpenHandlerResponse | undefined {
      if (!acceptsPreviewPopup(details.url, details.frameName, main.webContents.getURL(), origin())) return undefined;
      if (child && !child.isDestroyed()) { focus(); return { action: "deny" }; }
      const hint = parsePreviewPopupFeatures(details.features);
      const targetKind = hint.kind ?? "document";
      const anchor = main.isDestroyed() ? undefined : main.getBounds();
      const displaySeed = savedBoundsByKind[targetKind] ?? anchor ?? { x: 0, y: 0, width: 800, height: 600 };
      const area = screen.getDisplayMatching(displaySeed).workArea;
      const { bounds, kind, minWidth, minHeight } = resolveInitialPreviewBounds({
        hint,
        savedByKind: savedBoundsByKind,
        area,
        ...(anchor === undefined ? {} : { anchor }),
      });
      currentKind = kind;
      userResizedForSession = false;
      lastFitGeneration = -1;
      maximizeTransitionUntil = 0;
      pendingInitialBounds = bounds;
      return {
        action: "allow",
        outlivesOpener: false,
        overrideBrowserWindowOptions: {
          ...bounds,
          minWidth,
          minHeight,
          title: "Arkme · 文件预览",
          frame: true,
          titleBarStyle: "default",
          autoHideMenuBar: true,
          modal: false,
          alwaysOnTop: false,
          resizable: true,
          minimizable: true,
          maximizable: true,
          backgroundColor: kind === "image" ? "#141518" : "#ffffff",
          fullscreen: false,
        },
      };
    },
  };
}
