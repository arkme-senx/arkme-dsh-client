import { describe, expect, it, vi } from "vitest";
import {
  clampMiniAppWindowBounds,
  isValidMiniAppPreviewUrl,
  MAX_MINIAPP_WINDOWS,
  MINIAPP_WINDOW_NATIVE_HEADER_HEIGHT_PX,
  MINIAPP_WINDOW_UNIFIED_HEADER_HEIGHT_PX,
  MiniAppWindows,
  resolveMiniAppTitleBarOverlay,
  resolveMiniAppWindowChrome,
  type MiniAppWindowHandle,
  type MiniAppWindowOpenGuardResult,
  type MiniAppWindowPreferredChrome,
  type MiniAppWindowResolvedChrome,
  type MiniAppWindowTarget,
} from "../src/miniapp-windows.js";

function makeTarget(overrides: Partial<MiniAppWindowTarget> = {}): MiniAppWindowTarget {
  const sessionId = overrides.sessionId ?? "sess-1";
  const extensionId = overrides.extensionId ?? "mp-0123456789abcdef0123456789abcdef";
  return {
    accountKey: "prod:11",
    windowKey: `prod:11:${extensionId}:`,
    sessionId,
    extensionId,
    title: "团队看板",
    session: {
      sessionId,
      extensionId,
      name: "团队看板",
      version: "1.0.0",
      previewUrl: `http://127.0.0.1:45123/miniapp-preview/${sessionId}/index.html`,
      sourceKind: "cloud",
    },
    ...overrides,
  };
}

function setup(options?: {
  canOpen?: () => MiniAppWindowOpenGuardResult;
  loadHook?: (id: number) => Promise<void>;
  resolveChrome?: (preferredChrome?: MiniAppWindowPreferredChrome) => MiniAppWindowResolvedChrome;
}) {
  let scope = "runtime-1";
  const windows: Array<MiniAppWindowHandle & {
    triggerClosed(): void;
    minimized: boolean;
    fullScreen: boolean;
    closed: boolean;
    createdTarget: MiniAppWindowTarget;
  }> = [];
  const notifyClosed = vi.fn();
  const notifyPrefillArko = vi.fn();
  const manager = new MiniAppWindows({
    scope: () => scope,
    ...(options?.canOpen ? { canOpen: options.canOpen } : {}),
    ...(options?.resolveChrome ? { resolveChrome: options.resolveChrome } : {}),
    notifyClosed,
    notifyPrefillArko,
    create: (target) => {
      const id = windows.length + 1;
      const closedListeners: Array<() => void> = [];
      const win = {
        id,
        minimized: false,
        fullScreen: false,
        closed: false,
        createdTarget: target,
        show: vi.fn(),
        focus: vi.fn(),
        restore: vi.fn(() => { win.minimized = false; }),
        maximize: vi.fn(),
        isMinimized: () => win.minimized,
        isFullScreen: () => win.fullScreen,
        close: vi.fn(() => {
          if (win.closed) return;
          win.closed = true;
          for (const listener of [...closedListeners]) listener();
        }),
        destroy: vi.fn(() => {
          if (win.closed) return;
          win.closed = true;
          for (const listener of [...closedListeners]) listener();
        }),
        load: vi.fn(async () => {
          await options?.loadHook?.(id);
        }),
        setTitle: vi.fn(),
        setLayoutBounds: vi.fn(),
        send: vi.fn(),
        on: (_event: "closed", listener: () => void) => {
          closedListeners.push(listener);
        },
        triggerClosed: () => {
          win.closed = true;
          for (const listener of [...closedListeners]) listener();
        },
      };
      windows.push(win);
      return win;
    },
  });
  manager.setAccount("prod:11");
  return {
    manager,
    windows,
    notifyClosed,
    notifyPrefillArko,
    changeScope: () => { scope = "runtime-2"; },
  };
}

describe("MiniAppWindows", () => {
  it("opens multiple independent miniapp windows simultaneously and deduplicates identical windowKey", async () => {
    const { manager, windows } = setup();
    const t1 = makeTarget({ sessionId: "s-1", extensionId: "mp-1", windowKey: "prod:11:mp-1:" });
    const t2 = makeTarget({ sessionId: "s-2", extensionId: "mp-2", windowKey: "prod:11:mp-2:" });

    await manager.open(t1);
    await manager.open(t2);
    expect(windows).toHaveLength(2);
    expect(manager.size).toBe(2);

    windows[0]!.minimized = true;
    expect(manager.focusExisting("prod:11", "prod:11:mp-1:")).toBe(true);
    expect(windows[0]!.restore).toHaveBeenCalledOnce();
    expect(windows[0]!.focus).toHaveBeenCalledTimes(2);

    // Re-opening same windowKey + same sessionId focuses instead of spawning a 3rd window
    await manager.open(t1);
    expect(windows).toHaveLength(2);
  });

  it("serializes 3+ concurrent opens for the same windowKey without spawning duplicate windows", async () => {
    let resolveLoad!: () => void;
    const { manager, windows } = setup({
      loadHook: () => new Promise<void>(resolve => { resolveLoad = resolve; }),
    });
    const t1 = makeTarget();
    const p1 = manager.open(t1);
    const p2 = manager.open(t1);
    const p3 = manager.open(t1);
    resolveLoad();
    await Promise.all([p1, p2, p3]);
    expect(windows).toHaveLength(1);
    expect(manager.size).toBe(1);
  });

  it("updates existing window via context-changed and notifies closure of previous session when sessionId changes", async () => {
    const { manager, windows, notifyClosed } = setup();
    const first = makeTarget({ sessionId: "s-old", windowKey: "local:prod:11:mp-dev" });
    const second = makeTarget({
      sessionId: "s-new",
      windowKey: "local:prod:11:mp-dev",
      title: "团队看板 v2",
      initialBounds: { width: 1380, height: 900 },
    });

    await manager.open(first);
    expect(manager.registerVisit(1, { sessionId: "s-old", visitId: "visit-1", openedAtMs: 12345 })).toBe(true);
    await manager.open(second);

    expect(windows).toHaveLength(1);
    expect(windows[0]!.send).toHaveBeenCalledWith("context-changed", expect.objectContaining({ sessionId: "s-new" }));
    expect(windows[0]!.setTitle).toHaveBeenCalledWith("团队看板 v2");
    expect(windows[0]!.setLayoutBounds).toHaveBeenCalledWith({ width: 1380, height: 900 });
    expect(notifyClosed).toHaveBeenCalledWith({
      accountKey: "prod:11",
      windowKey: "local:prod:11:mp-dev",
      sessionId: "s-old",
      visitId: "visit-1",
      openedAtMs: 12345,
    });
  });

  it("blocks opening when device is locked or runtime refresh is active", async () => {
    let locked = true;
    const { manager, windows } = setup({
      canOpen: () => locked ? { ok: false, reason: "设备已锁定，请解锁后再打开小程序" } : { ok: true },
    });
    await expect(manager.open(makeTarget())).rejects.toThrow("设备已锁定");
    expect(windows).toHaveLength(0);
    expect(manager.focusExisting("prod:11", makeTarget().windowKey)).toBe(false);

    locked = false;
    await manager.open(makeTarget());
    expect(windows).toHaveLength(1);
  });

  it("destroys newly created window if device locks or account changes during async load", async () => {
    let locked = false;
    const { manager, windows } = setup({
      canOpen: () => locked ? { ok: false, reason: "正在刷新运行环境，请稍后再试" } : { ok: true },
      loadHook: async () => { locked = true; },
    });
    await expect(manager.open(makeTarget())).rejects.toThrow("正在刷新运行环境");
    expect(windows[0]!.destroy).toHaveBeenCalledOnce();
    expect(manager.size).toBe(0);
  });

  it("enforces MAX_MINIAPP_WINDOWS limit", async () => {
    const { manager } = setup();
    for (let i = 0; i < MAX_MINIAPP_WINDOWS; i += 1) {
      await manager.open(makeTarget({ sessionId: `s-${i}`, extensionId: `mp-${i}`, windowKey: `prod:11:mp-${i}:` }));
    }
    await expect(manager.open(makeTarget({ sessionId: "s-over", extensionId: "mp-over", windowKey: "prod:11:mp-over:" })))
      .rejects.toThrow(`上限（${MAX_MINIAPP_WINDOWS} 个）`);
  });

  it("invalidates and closes existing miniapp windows on account switch and notifies close once", async () => {
    const { manager, windows, notifyClosed } = setup();
    await manager.open(makeTarget());
    manager.registerVisit(1, { sessionId: "sess-1", visitId: "visit-a", openedAtMs: 999 });

    manager.setAccount("prod:22");
    expect(windows[0]!.send).toHaveBeenCalledWith("invalidated", undefined);
    expect(windows[0]!.destroy).toHaveBeenCalledOnce();
    expect(manager.size).toBe(0);
    expect(notifyClosed).toHaveBeenCalledTimes(1);
    expect(notifyClosed).toHaveBeenCalledWith({
      accountKey: "prod:11",
      windowKey: "prod:11:mp-0123456789abcdef0123456789abcdef:",
      sessionId: "sess-1",
      visitId: "visit-a",
      openedAtMs: 999,
    });
  });

  it("normalizes account keys consistently across setAccount, open, and focusExisting", async () => {
    const { manager, windows } = setup();
    manager.setAccount("  prod:11  ");
    await manager.open(makeTarget({ accountKey: "prod:11" }));
    expect(windows).toHaveLength(1);
    expect(manager.focusExisting("  prod:11 ", "prod:11:mp-0123456789abcdef0123456789abcdef:", "sess-1")).toBe(true);
    expect(manager.focusExisting("prod:11", "prod:11:mp-0123456789abcdef0123456789abcdef:", "sess-other")).toBe(false);
    // Whitespace-only account acts as logout and tears down existing windows
    manager.setAccount("   ");
    expect(manager.size).toBe(0);
    expect(windows[0]!.destroy).toHaveBeenCalledOnce();
  });

  it("reconciles stale runtime scope by destroying zombie windows, zeroing size, emitting closed once, and freeing capacity", async () => {
    const { manager, windows, notifyClosed, changeScope } = setup();
    await manager.open(makeTarget({ sessionId: "s-1", extensionId: "mp-1", windowKey: "prod:11:mp-1:" }));
    manager.registerVisit(1, { sessionId: "s-1", visitId: "v-scope", openedAtMs: 500 });
    expect(manager.size).toBe(1);

    changeScope();
    // Reading size (used by runtime-inplace-refresh) immediately reclaims stale-scope windows
    expect(manager.size).toBe(0);
    expect(windows[0]!.send).toHaveBeenCalledWith("invalidated", undefined);
    expect(windows[0]!.destroy).toHaveBeenCalledOnce();
    expect(notifyClosed).toHaveBeenCalledTimes(1);
    expect(notifyClosed).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s-1", visitId: "v-scope" }));

    // Fresh open under new scope succeeds without being blocked by the stale window
    await manager.open(makeTarget({ sessionId: "s-2", extensionId: "mp-1", windowKey: "prod:11:mp-1:" }));
    expect(windows).toHaveLength(2);
    expect(manager.size).toBe(1);
  });

  it("blocks child IPC mutations (prefillArko, setLayoutBounds, setTitle) while device is locked", async () => {
    let locked = false;
    const { manager, windows, notifyPrefillArko } = setup({
      canOpen: () => locked ? { ok: false, reason: "设备已锁定，请解锁后再打开小程序" } : { ok: true },
    });
    await manager.open(makeTarget());
    locked = true;
    expect(manager.isActive(1)).toBe(false);
    expect(manager.context(1)).toBeUndefined();
    expect(manager.prefillArko(1, "injected while locked")).toBe(false);
    expect(manager.setLayoutBounds(1, { width: 1200, height: 800 })).toBe(false);
    expect(manager.setTitle(1, "locked title")).toBe(false);
    expect(notifyPrefillArko).not.toHaveBeenCalled();
    expect(windows[0]!.setLayoutBounds).not.toHaveBeenCalled();
    // Explicit close still works even when locked
    manager.close(1);
    expect(windows[0]!.close).toHaveBeenCalledOnce();
  });

  it("escalates close(id) to destroy() when graceful close is cancelled or hung", async () => {
    vi.useFakeTimers();
    try {
      const notifyClosed = vi.fn();
      const destroy = vi.fn();
      const close = vi.fn(); // intentionally does NOT emit 'closed' (simulates cancelled beforeunload)
      const manager = new MiniAppWindows({
        scope: () => "s1",
        forceCloseTimeoutMs: 500,
        notifyClosed,
        create: () => ({
          id: 1,
          show: vi.fn(),
          focus: vi.fn(),
          restore: vi.fn(),
          maximize: vi.fn(),
          isMinimized: () => false,
          close,
          destroy,
          load: vi.fn(async () => {}),
          setTitle: vi.fn(),
          setLayoutBounds: vi.fn(),
          send: vi.fn(),
          on: vi.fn(),
        }),
      });
      manager.setAccount("prod:11");
      await manager.open(makeTarget());
      manager.close(1);
      expect(close).toHaveBeenCalledOnce();
      expect(destroy).not.toHaveBeenCalled();
      expect(manager.size).toBe(1);

      vi.advanceTimersByTime(500);
      expect(destroy).toHaveBeenCalledOnce();
      expect(manager.size).toBe(0);
      expect(notifyClosed).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels pending force-close timer when window is refocused or reopened before escalation timeout", async () => {
    vi.useFakeTimers();
    try {
      const destroy = vi.fn();
      const close = vi.fn();
      const manager = new MiniAppWindows({
        scope: () => "s1",
        forceCloseTimeoutMs: 500,
        create: () => ({
          id: 1,
          show: vi.fn(),
          focus: vi.fn(),
          restore: vi.fn(),
          maximize: vi.fn(),
          isMinimized: () => false,
          close,
          destroy,
          load: vi.fn(async () => {}),
          setTitle: vi.fn(),
          setLayoutBounds: vi.fn(),
          send: vi.fn(),
          on: vi.fn(),
        }),
      });
      manager.setAccount("prod:11");
      const target = makeTarget();
      await manager.open(target);
      manager.close(1);
      expect(manager.focusExisting("prod:11", target.windowKey)).toBe(true);
      vi.advanceTimersByTime(1_000);
      expect(destroy).not.toHaveBeenCalled();
      expect(manager.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("validates preview URLs, share URLs, bounds, and forwards prefillArko only from active child", async () => {
    expect(isValidMiniAppPreviewUrl("http://127.0.0.1:41234/miniapp-preview/s1/index.html")).toBe(true);
    expect(isValidMiniAppPreviewUrl("https://evil.example/miniapp-preview/s1/index.html")).toBe(false);
    expect(isValidMiniAppPreviewUrl("http://127.0.0.1:41234/other/index.html")).toBe(false);
    expect(isValidMiniAppPreviewUrl("javascript:alert(1)")).toBe(false);

    const { manager, notifyPrefillArko, changeScope } = setup();
    await expect(manager.open(makeTarget({
      session: {
        sessionId: "sess-1",
        extensionId: "mp-0123456789abcdef0123456789abcdef",
        previewUrl: "https://attacker.test/miniapp-preview/sess-1/index.html",
      },
    }))).rejects.toThrow("Invalid miniapp preview URL");

    await manager.open(makeTarget());
    expect(manager.prefillArko(1, "请帮我升级宽屏")).toBe(true);
    expect(notifyPrefillArko).toHaveBeenCalledWith({ accountKey: "prod:11", prompt: "请帮我升级宽屏" });

    changeScope();
    expect(manager.isActive(1)).toBe(false);
    expect(manager.prefillArko(1, "stale")).toBe(false);
  });

  it("clamps oversized wide window bounds inside small display workArea", () => {
    const workArea = { x: 0, y: 25, width: 1280, height: 775 };
    const clamped = clampMiniAppWindowBounds({ width: 1380, height: 960 }, workArea, { cascadeIndex: 2 });
    expect(clamped.width).toBe(1280);
    expect(clamped.height).toBe(775);
    expect(clamped.x).toBe(0);
    expect(clamped.y).toBe(25);
  });

  it("negotiates creation-time chrome safely across macOS, Windows, Linux, old plugins, and kill switch", () => {
    expect(resolveMiniAppWindowChrome("unified-v1", "darwin")).toEqual({
      mode: "unified-mac",
      heightPx: MINIAPP_WINDOW_UNIFIED_HEADER_HEIGHT_PX,
      trafficLightInsetPx: 76,
      isFullScreen: false,
    });
    expect(resolveMiniAppWindowChrome("unified-v1", "win32")).toEqual({
      mode: "unified-win",
      heightPx: MINIAPP_WINDOW_UNIFIED_HEADER_HEIGHT_PX,
      windowControlsOverlay: true,
      isFullScreen: false,
    });
    expect(resolveMiniAppWindowChrome("unified-v1", "linux")).toEqual({
      mode: "native",
      heightPx: MINIAPP_WINDOW_NATIVE_HEADER_HEIGHT_PX,
    });
    // Old plugin omits preferredChrome -> shell must keep native titlebar on every OS
    expect(resolveMiniAppWindowChrome(undefined, "darwin")).toEqual({
      mode: "native",
      heightPx: MINIAPP_WINDOW_NATIVE_HEADER_HEIGHT_PX,
    });
    expect(resolveMiniAppWindowChrome(undefined, "win32")).toEqual({
      mode: "native",
      heightPx: MINIAPP_WINDOW_NATIVE_HEADER_HEIGHT_PX,
    });
    // Emergency kill switch forces native fallback
    expect(resolveMiniAppWindowChrome("unified-v1", "darwin", { disableUnified: true })).toEqual({
      mode: "native",
      heightPx: MINIAPP_WINDOW_NATIVE_HEADER_HEIGHT_PX,
    });
    // Windows titleBarOverlay keeps transparent background + 36px height + theme-contrasting symbols
    expect(resolveMiniAppTitleBarOverlay(false)).toEqual({
      color: "#00000000",
      symbolColor: "#17191c",
      height: MINIAPP_WINDOW_UNIFIED_HEADER_HEIGHT_PX,
    });
    expect(resolveMiniAppTitleBarOverlay(true)).toEqual({
      color: "#00000000",
      symbolColor: "#e5e7eb",
      height: MINIAPP_WINDOW_UNIFIED_HEADER_HEIGHT_PX,
    });
  });

  it("stamps host-resolved chrome onto target, ignores spoofed renderer resolvedChrome, and preserves chrome across context-changed and fullscreen", async () => {
    const { manager, windows } = setup({
      resolveChrome: preferred => resolveMiniAppWindowChrome(preferred, "darwin"),
    });

    // Old plugin (no preferredChrome) trying to spoof resolvedChrome must still get native mode
    await manager.open({
      ...makeTarget({ sessionId: "s-old-plugin", extensionId: "mp-old", windowKey: "cloud:prod:11:mp-old:" }),
      resolvedChrome: { mode: "unified-mac", heightPx: 36, trafficLightInsetPx: 76 },
    });
    expect(windows[0]!.createdTarget.resolvedChrome).toEqual({
      mode: "native",
      heightPx: MINIAPP_WINDOW_NATIVE_HEADER_HEIGHT_PX,
    });

    // New plugin requesting unified-v1 gets unified-mac; hot-swap preserves resolvedChrome + live fullscreen state
    await manager.open(makeTarget({
      sessionId: "s-dev-1",
      extensionId: "mp-dev",
      windowKey: "local:prod:11:mp-dev",
      preferredChrome: "unified-v1",
    }));
    expect(windows[1]!.createdTarget.resolvedChrome).toEqual({
      mode: "unified-mac",
      heightPx: MINIAPP_WINDOW_UNIFIED_HEADER_HEIGHT_PX,
      trafficLightInsetPx: 76,
      isFullScreen: false,
    });

    windows[1]!.fullScreen = true;
    expect(manager.context(2)?.resolvedChrome?.isFullScreen).toBe(true);

    // Hot-swap session without repeating preferredChrome still keeps the open BrowserWindow's creation-time preferredChrome & unified-mac chrome
    await manager.open(makeTarget({
      sessionId: "s-dev-2",
      extensionId: "mp-dev",
      windowKey: "local:prod:11:mp-dev",
    }));
    expect(windows[1]!.send).toHaveBeenCalledWith(
      "context-changed",
      expect.objectContaining({
        sessionId: "s-dev-2",
        preferredChrome: "unified-v1",
        resolvedChrome: expect.objectContaining({
          mode: "unified-mac",
          heightPx: MINIAPP_WINDOW_UNIFIED_HEADER_HEIGHT_PX,
          isFullScreen: true,
        }),
      }),
    );

    // Conversely, a window created as native (old plugin without preferredChrome) keeps preferredChrome undefined on hot-swap
    await manager.open(makeTarget({
      sessionId: "s-old-plugin-2",
      extensionId: "mp-old",
      windowKey: "cloud:prod:11:mp-old:",
      preferredChrome: "unified-v1",
    }));
    expect(windows[0]!.send).toHaveBeenCalledWith(
      "context-changed",
      expect.objectContaining({
        sessionId: "s-old-plugin-2",
        resolvedChrome: expect.objectContaining({
          mode: "native",
          heightPx: MINIAPP_WINDOW_NATIVE_HEADER_HEIGHT_PX,
        }),
      }),
    );
    expect(manager.context(1)?.preferredChrome).toBeUndefined();
  });

  it("sanitizes optional teamLabel, teamScene and teamAccentColor on window target", async () => {
    const { manager } = setup();
    await manager.open(makeTarget({
      sessionId: "s-fam",
      extensionId: "mp-fam",
      windowKey: "cloud:prod:11:mp-fam:id:1|",
      teamLabel: "  我们家  ",
      teamScene: "FAMILY" as unknown as "family",
      teamAccentColor: "#D97706",
    }));
    expect(manager.context(1)).toMatchObject({
      teamLabel: "我们家",
      teamScene: "family",
      teamAccentColor: "#D97706",
    });

    await manager.open(makeTarget({
      sessionId: "s-bad",
      extensionId: "mp-bad",
      windowKey: "cloud:prod:11:mp-bad:id:2|",
      teamLabel: "   \u200B\u202E  ",
      teamScene: "invalid-scene" as unknown as "family",
      teamAccentColor: "javascript:red",
    }));
    expect(manager.context(2)?.teamLabel).toBeUndefined();
    expect(manager.context(2)?.teamScene).toBeUndefined();
    expect(manager.context(2)?.teamAccentColor).toBeUndefined();

    const longEmoji = `${"家".repeat(47)}🏠🎉`;
    await manager.open(makeTarget({
      sessionId: "s-emoji",
      extensionId: "mp-emoji",
      windowKey: "cloud:prod:11:mp-emoji:id:3|",
      teamLabel: longEmoji,
      teamAccentColor: " #d97706 ",
    }));
    const ctx3 = manager.context(3);
    expect(Array.from(ctx3?.teamLabel ?? "").length).toBe(48);
    expect(ctx3?.teamLabel).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(ctx3?.teamAccentColor).toBe("#d97706");
  });

  it("returns normal live bounds via getBounds() only for active child windows", async () => {
    const liveBounds = { width: 920, height: 680, maximized: false, fullScreen: false };
    const manager = new MiniAppWindows({
      scope: () => "runtime-1",
      create: () => ({
        id: 10,
        show: vi.fn(),
        focus: vi.fn(),
        restore: vi.fn(),
        maximize: vi.fn(),
        isMinimized: () => false,
        isFullScreen: () => liveBounds.fullScreen,
        close: vi.fn(),
        destroy: vi.fn(),
        load: vi.fn(async () => {}),
        setTitle: vi.fn(),
        setLayoutBounds: vi.fn(),
        getNormalBounds: () => ({ ...liveBounds }),
        send: vi.fn(),
        on: vi.fn(),
      }),
    });
    manager.setAccount("prod:11");
    await manager.open(makeTarget());
    expect(manager.getBounds(10)).toEqual(liveBounds);
    expect(manager.getBounds(999)).toBeNull();
    manager.setAccount("prod:22");
    expect(manager.getBounds(10)).toBeNull();
  });

  it("pre-warms 1 hidden standby window without occupying MAX_MINIAPP_WINDOWS, claims it cleanly, and tears down on account/lock/idle/closeAll", async () => {
    vi.useFakeTimers();
    try {
      let scope = "runtime-1";
      let guard: MiniAppWindowOpenGuardResult = { ok: true };
      let nextId = 100;
      const createdFresh: number[] = [];
      const createdStandby: Array<{
        id: number;
        destroyed: boolean;
        closedListeners: Array<() => void>;
        load: ReturnType<typeof vi.fn>;
        show: ReturnType<typeof vi.fn>;
        focus: ReturnType<typeof vi.fn>;
        destroy: ReturnType<typeof vi.fn>;
        prepareForClaim: ReturnType<typeof vi.fn>;
      }> = [];

      const makeHandle = (isStandby: boolean) => {
        const id = nextId++;
        const closedListeners: Array<() => void> = [];
        const rec = {
          id,
          destroyed: false,
          closedListeners,
          load: vi.fn(async () => {}),
          show: vi.fn(),
          focus: vi.fn(),
          restore: vi.fn(),
          maximize: vi.fn(),
          isMinimized: () => false,
          isFullScreen: () => false,
          isDestroyed: () => rec.destroyed,
          close: vi.fn(() => {
            rec.destroyed = true;
            for (const fn of [...closedListeners]) fn();
          }),
          destroy: vi.fn(() => {
            rec.destroyed = true;
            for (const fn of [...closedListeners]) fn();
          }),
          setTitle: vi.fn(),
          setLayoutBounds: vi.fn(),
          prepareForClaim: vi.fn(),
          send: vi.fn(),
          on: (_event: "closed", listener: () => void) => { closedListeners.push(listener); },
        };
        if (isStandby) createdStandby.push(rec);
        else createdFresh.push(id);
        return rec;
      };

      const manager = new MiniAppWindows({
        scope: () => scope,
        canOpen: () => guard,
        resolveChrome: preferred => resolveMiniAppWindowChrome(preferred, "darwin"),
        create: () => makeHandle(false),
        createStandby: () => makeHandle(true),
        standbyWarmDelayMs: 100,
        standbyIdleTtlMs: 5_000,
      });

      // Logging in schedules a standby window without counting toward active size
      manager.setAccount("prod:11");
      expect(manager.hasStandby).toBe(false);
      vi.advanceTimersByTime(120);
      expect(manager.hasStandby).toBe(true);
      expect(manager.size).toBe(0);
      expect(createdStandby.length).toBe(1);

      const warm1 = createdStandby[0]!;
      // Standby is NOT exposed as an active miniapp window (for main-process privilege checks),
      // while isActiveOrStandby allows parked renderer health checks and awaitContext holds pending promise.
      expect(manager.isActive(warm1.id)).toBe(false);
      expect(manager.isActiveOrStandby(warm1.id)).toBe(true);
      const pendingCtxPromise = Promise.resolve(manager.awaitContext(warm1.id));

      // Same-account setAccount call (invoked before open) MUST NOT discard valid warm standby
      manager.setAccount("prod:11");
      expect(manager.hasStandby).toBe(true);
      expect(warm1.destroy).not.toHaveBeenCalled();

      // Opening a unified-v1 window claims warm1 without calling create()!
      const target1 = makeTarget({ sessionId: "s-warm-1", preferredChrome: "unified-v1" });
      await manager.open(target1);
      expect(createdFresh.length).toBe(0);
      expect(warm1.prepareForClaim).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s-warm-1" }), 0);
      expect(warm1.show).toHaveBeenCalledTimes(1);
      expect(warm1.focus).toHaveBeenCalledTimes(1);
      expect(manager.isActive(warm1.id)).toBe(true);
      await expect(pendingCtxPromise).resolves.toMatchObject({ sessionId: "s-warm-1" });

      // Standby automatically replenishes after warm delay
      vi.advanceTimersByTime(120);
      expect(createdStandby.length).toBe(2);
      const warm2 = createdStandby[1]!;
      const pendingCtx2 = Promise.resolve(manager.awaitContext(warm2.id));

      // Account switch immediately destroys warm2 and resolves pending context with null (zero cross-account leak)
      manager.setAccount("prod:22");
      expect(warm2.destroy).toHaveBeenCalledTimes(1);
      await expect(pendingCtx2).resolves.toBeNull();
      expect(manager.size).toBe(0);

      // Fresh standby for prod:22 expires cleanly on idle TTL
      vi.advanceTimersByTime(120);
      expect(createdStandby.length).toBe(3);
      const warm3 = createdStandby[2]!;
      vi.advanceTimersByTime(5_100);
      expect(warm3.destroy).toHaveBeenCalledTimes(1);
      expect(manager.hasStandby).toBe(false);

      // Device lock destroys standby during reconcileScope and prevents new standby creation
      manager.setAccount("prod:33");
      vi.advanceTimersByTime(120);
      expect(createdStandby.length).toBe(4);
      const warm4 = createdStandby[3]!;
      guard = { ok: false, reason: "设备已锁定" };
      manager.reconcileScope();
      expect(warm4.destroy).toHaveBeenCalledTimes(1);
      expect(manager.hasStandby).toBe(false);

      // closeAll destroys standby cleanly
      guard = { ok: true };
      scope = "runtime-2";
      manager.setAccount("prod:44");
      vi.advanceTimersByTime(120);
      expect(createdStandby.length).toBe(5);
      const warm5 = createdStandby[4]!;
      manager.closeAll();
      expect(warm5.destroy).toHaveBeenCalledTimes(1);
      expect(manager.hasStandby).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles standby preload rejection and prepareForClaim failure safely and falls back to fresh window creation", async () => {
    vi.useFakeTimers();
    try {
      let nextId = 300;
      let standbyMode: "fail-load" | "fail-claim" = "fail-load";
      let rejectWarmLoad!: (err: Error) => void;
      const freshIds: number[] = [];
      const standbyRecords: Array<{ id: number; destroy: ReturnType<typeof vi.fn> }> = [];

      const makeHandle = (isStandby: boolean) => {
        const id = nextId++;
        let destroyed = false;
        const closedListeners: Array<() => void> = [];
        const destroy = vi.fn(() => {
          destroyed = true;
          for (const fn of [...closedListeners]) fn();
        });
        const load = vi.fn(() => {
          if (isStandby && standbyMode === "fail-load") {
            return new Promise<void>((_resolve, reject) => { rejectWarmLoad = reject; });
          }
          return Promise.resolve();
        });
        const prepareForClaim = vi.fn(() => {
          if (isStandby && standbyMode === "fail-claim") {
            throw new Error("claim-failed-in-test");
          }
        });
        if (isStandby) standbyRecords.push({ id, destroy });
        else freshIds.push(id);
        return {
          id,
          show: vi.fn(),
          focus: vi.fn(),
          restore: vi.fn(),
          maximize: vi.fn(),
          isMinimized: () => false,
          isFullScreen: () => false,
          isDestroyed: () => destroyed,
          close: destroy,
          destroy,
          load,
          setTitle: vi.fn(),
          setLayoutBounds: vi.fn(),
          prepareForClaim,
          send: vi.fn(),
          on: (_event: "closed", listener: () => void) => { closedListeners.push(listener); },
        };
      };

      const manager = new MiniAppWindows({
        scope: () => "runtime-1",
        resolveChrome: preferred => resolveMiniAppWindowChrome(preferred, "darwin"),
        create: () => makeHandle(false),
        createStandby: () => makeHandle(true),
        standbyWarmDelayMs: 50,
        standbyIdleTtlMs: 5_000,
      });

      // 1. Standby load rejects while renderer awaits context -> discarded, waiter gets null, next open falls back to fresh create()
      manager.setAccount("prod:11");
      vi.advanceTimersByTime(60);
      expect(manager.hasStandby).toBe(true);
      const w1 = standbyRecords[0]!;
      const waiter1 = Promise.resolve(manager.awaitContext(w1.id));
      rejectWarmLoad(new Error("standby-load-err"));
      await Promise.resolve();
      await Promise.resolve();
      await expect(waiter1).resolves.toBeNull();
      expect(manager.hasStandby).toBe(false);
      expect(w1.destroy).toHaveBeenCalledTimes(1);

      standbyMode = "fail-claim";
      await manager.open(makeTarget({ sessionId: "s-fresh-after-load-err", windowKey: "k-1", preferredChrome: "unified-v1" }));
      expect(freshIds.length).toBe(1);
      expect(manager.size).toBe(1);

      // 2. Replenished standby throws inside prepareForClaim -> open rejects, waiter gets null, entry removed, window destroyed, subsequent open succeeds fresh
      vi.advanceTimersByTime(60);
      expect(manager.hasStandby).toBe(true);
      const w2 = standbyRecords[1]!;
      const waiter2 = Promise.resolve(manager.awaitContext(w2.id));
      await expect(
        manager.open(makeTarget({ sessionId: "s-claim-err", windowKey: "k-2", preferredChrome: "unified-v1" })),
      ).rejects.toThrow("claim-failed-in-test");
      await expect(waiter2).resolves.toBeNull();
      expect(w2.destroy).toHaveBeenCalledTimes(1);
      expect(manager.hasStandby).toBe(false);
      expect(manager.size).toBe(1);

      await manager.open(makeTarget({ sessionId: "s-fresh-after-claim-err", windowKey: "k-2", preferredChrome: "unified-v1" }));
      expect(freshIds.length).toBe(2);
      expect(manager.size).toBe(2);
      manager.closeAll();
    } finally {
      vi.useRealTimers();
    }
  });
});
