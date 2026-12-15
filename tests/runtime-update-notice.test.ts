import { EventEmitter } from "node:events";
import { ArkmeAppUpdateController } from "../src/app-update.js";
import { AppUpdateNoticeCoordinator } from "../src/app-update-notice.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  RUNTIME_UPDATE_NOTICE_CHANGED_CHANNEL,
  RUNTIME_UPDATE_NOTICE_DISMISS_CHANNEL,
  RUNTIME_UPDATE_NOTICE_OPEN_CHANNEL,
  RUNTIME_UPDATE_NOTICE_RESTART_APP_CHANNEL,
  RUNTIME_UPDATE_NOTICE_RESTART_CHANNEL,
  RUNTIME_UPDATE_NOTICE_RETRY_CHANNEL,
  RUNTIME_UPDATE_NOTICE_SNAPSHOT_CHANNEL,
  RuntimeUpdateNoticeCoordinator,
  installRuntimeUpdateNoticeStyles,
  registerRuntimeUpdateNoticeIpc,
  stageRuntimeUpdateInBackground,
  type RuntimeUpdateNativeNotification,
  type RuntimeUpdateNoticeWindow
} from "../src/runtime-update-notice.js";

const harnessOrigin = "http://127.0.0.1:4173";

function fixture(options: { focused?: boolean } = {}) {
  const sent: unknown[] = [];
  const notifications: RuntimeUpdateNativeNotification[] = [];
  const clickListeners: Array<() => void> = [];
  const closeListeners: Array<() => void> = [];
  const diagnostic = vi.fn();
  const relaunch = vi.fn();
  const quit = vi.fn();
  const window: RuntimeUpdateNoticeWindow = {
    getCurrentUrl: () => `${harnessOrigin}/workspace`,
    isDestroyed: () => false,
    isVisible: () => true,
    isFocused: () => options.focused ?? true,
    isMinimized: () => false,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    send: vi.fn((channel, snapshot) => {
      expect(channel).toBe(RUNTIME_UPDATE_NOTICE_CHANGED_CHANNEL);
      sent.push(snapshot);
    })
  };
  const coordinator = new RuntimeUpdateNoticeCoordinator({
    getHarnessOrigin: () => harnessOrigin,
    getWindow: () => window,
    createNotification: vi.fn(({ title, body }) => {
      expect(title).toBe("arkme");
      expect(body.length).toBeGreaterThan(0);
      const notification: RuntimeUpdateNativeNotification = {
        show: vi.fn(),
        close: vi.fn(),
        onClose(listener) { closeListeners.push(listener); },
        onClick(listener) { clickListeners.push(listener); },
        onFailed: vi.fn()
      };
      notifications.push(notification);
      return notification;
    }),
    relaunch,
    quit,
    diagnostic
  });
  return { closeListeners, clickListeners, coordinator, diagnostic, notifications, quit, relaunch, sent, window };
}

describe("RuntimeUpdateNoticeCoordinator", () => {
  it("keeps a dismissed installation hidden until completion creates a new message", () => {
    const { coordinator, sent } = fixture();

    const installing = coordinator.beginInstallation("attempt-1");
    expect(installing).toEqual({
      schemaVersion: 1,
      messageId: "attempt-1:installing",
      kind: "installing",
      visible: true
    });
    coordinator.beginInstallation("attempt-1");
    expect(sent).toHaveLength(1);

    expect(coordinator.dismiss("https://attacker.test", installing.messageId)).toBe(false);
    expect(coordinator.dismiss(`${harnessOrigin}/workspace`, "wrong-message")).toBe(false);
    expect(coordinator.dismiss(`${harnessOrigin}/workspace`, installing.messageId)).toBe(true);
    expect(coordinator.snapshot(`${harnessOrigin}/workspace`)).toMatchObject({
      messageId: installing.messageId,
      visible: false
    });

    coordinator.beginInstallation("attempt-1");
    expect(coordinator.snapshot(`${harnessOrigin}/workspace`)).toMatchObject({ visible: false });

    const installed = coordinator.completeInstallation("attempt-1");
    expect(installed).toMatchObject({
      messageId: "attempt-1:installed",
      kind: "installed",
      visible: true
    });
    expect(sent).toHaveLength(3);
  });

  it("rejects unauthorized snapshots and restart requests that are stale or not installed", () => {
    const { coordinator, quit, relaunch } = fixture();
    expect(coordinator.snapshot("file:///tmp/status.html")).toBeNull();
    const installing = coordinator.beginInstallation("attempt-2");

    expect(coordinator.restart(`${harnessOrigin}/workspace`, installing.messageId)).toBe(false);
    const installed = coordinator.completeInstallation("attempt-2");
    expect(coordinator.restart("https://attacker.test", installed.messageId)).toBe(false);
    expect(coordinator.restart(`${harnessOrigin}/workspace`, "attempt-1:installed")).toBe(false);
    expect(coordinator.restart(`${harnessOrigin}/workspace`, installed.messageId)).toBe(true);
    expect(coordinator.restart(`${harnessOrigin}/workspace`, installed.messageId)).toBe(false);
    expect(relaunch).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
  });

  it("shows native notifications only when the Harness window is not focused", () => {
    const { clickListeners, coordinator, notifications, window } = fixture({ focused: false });

    coordinator.beginInstallation("attempt-3");
    coordinator.completeInstallation("attempt-3");
    expect(notifications).toHaveLength(2);
    expect(notifications[0]?.show).toHaveBeenCalledOnce();
    clickListeners[0]?.();
    expect(window.show).toHaveBeenCalledOnce();
    expect(window.focus).toHaveBeenCalledOnce();

    const foreground = fixture({ focused: true });
    foreground.coordinator.beginInstallation("attempt-4");
    expect(foreground.notifications).toHaveLength(0);
  });
});

describe("client update suppresses runtime notices", () => {
  const client = (status: "idle" | "checking" | "current" | "available" | "downloading" | "downloaded" | "installing" | "failed", canAutoInstall = true) => ({ status, canAutoInstall });

  it.each(["available", "downloading", "downloaded", "installing"] as const)("silences all runtime transitions while the client is %s", async status => {
    const { coordinator, notifications, sent, relaunch, quit } = fixture({ focused: false });
    coordinator.setAppUpdateState(client(status));
    await expect(stageRuntimeUpdateInBackground({
      attemptId: "silent",
      coordinator,
      stageLatest: async progress => {
        progress({ kind: "runtime-installing", phase: "download", harnessPercent: 0, pluginPercent: 0 });
        expect(coordinator.beginInstallation("silent").visible).toBe(false);
        return "staged";
      }
    })).resolves.toBe("staged");
    expect(coordinator.snapshot(`${harnessOrigin}/workspace`)).toMatchObject({ kind: "installed", visible: false });
    expect(sent).toHaveLength(2);
    expect(sent.every(value => (value as {visible: boolean}).visible === false)).toBe(true);
    expect(notifications).toHaveLength(0);
    expect(relaunch).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
  });

  it.each(["idle", "checking", "current", "failed"] as const)("restores the latest state without replaying native notifications when the client becomes %s", status => {
    const { coordinator, notifications, sent } = fixture({ focused: false });
    coordinator.setAppUpdateState(client("downloaded"));
    coordinator.beginInstallation("silent");
    coordinator.completeInstallation("silent");
    coordinator.setAppUpdateState(client(status));
    expect(coordinator.snapshot(`${harnessOrigin}/workspace`)).toMatchObject({ kind: "installed", visible: true });
    expect(sent.at(-1)).toMatchObject({ kind: "installed", visible: true });
    expect(notifications).toHaveLength(0);
    coordinator.beginInstallation("next");
    expect(notifications).toHaveLength(1);
  });

  it("keeps runtime updates silent after collapsing the real client notice and restores them on download failure", async () => {
    const { coordinator, notifications } = fixture({ focused: false });
    const updater = Object.assign(new EventEmitter(), {
      autoDownload: true, autoInstallOnAppQuit: true, allowDowngrade: false,
      checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo: {
        version: "1.3.0",
        files: [{ url: "arkme-1.3.0-vc2-x64.exe", sha512: Buffer.alloc(64, 1).toString("base64"), size: 100 }]
      } }),
      downloadUpdate: async (): Promise<string[]> => { throw new Error("offline"); },
      quitAndInstall: vi.fn()
    });
    const controller = new ArkmeAppUpdateController({
      currentVersion: "1.2.0", currentVersionCode: 1,
      serviceBaseUrl: "https://api.jotmo.cc", platform: "win32", arch: "x64",
      createUpdater: () => updater,
      fetchImpl: async () => new Response(JSON.stringify({
        version: "1.3.0", versionCode: 2,
        downloadUrl: "https://cdn.example.test/stable/arkme-1.3.0-vc2-x64.exe",
        updateFeedUrl: "https://cdn.example.test/stable/"
      }))
    });
    const clientNotice = new AppUpdateNoticeCoordinator({
      statusPageUrl: "file:///status.html", getHarnessOrigin: () => harnessOrigin,
      getWindow: () => ({ webContentsId: 1, getCurrentUrl: () => harnessOrigin, send: vi.fn() }),
      openExternal: async () => {}
    });
    clientNotice.attach(controller);
    coordinator.setAppUpdateState(controller.snapshotNow());
    controller.subscribe(state => coordinator.setAppUpdateState(state));
    await expect(controller.checkNow()).resolves.toMatchObject({ status: "available", canAutoInstall: true });
    const sender = { webContentsId: 1, isMainFrame: true, url: harnessOrigin };
    expect(clientNotice.collapse(sender)).toBe(true);
    expect(clientNotice.snapshot(sender)?.expanded).toBe(false);
    coordinator.beginInstallation("collapsed-client");
    coordinator.completeInstallation("collapsed-client");
    expect(coordinator.snapshot(harnessOrigin)).toMatchObject({ kind: "installed", visible: false });
    await expect(controller.download()).resolves.toMatchObject({ status: "failed" });
    expect(coordinator.snapshot(harnessOrigin)).toMatchObject({ kind: "installed", visible: true });
    expect(notifications).toHaveLength(0);
    expect(updater.autoInstallOnAppQuit).toBe(false);
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it("keeps manual-only client updates from hiding runtime notices", () => {
    const { coordinator, notifications } = fixture({ focused: false });
    coordinator.setAppUpdateState(client("available", false));
    expect(coordinator.beginInstallation("manual").visible).toBe(true);
    expect(notifications).toHaveLength(1);
  });

  it("hides an existing notice and closes outstanding native notifications only once", () => {
    const { coordinator, notifications, sent, closeListeners } = fixture({ focused: false });
    coordinator.beginInstallation("existing");
    coordinator.completeInstallation("existing");
    closeListeners[0]?.(); // Already dismissed by the OS/user.
    coordinator.setAppUpdateState(client("available"));
    expect(sent.at(-1)).toMatchObject({ kind: "installed", visible: false });
    expect(notifications[0]?.close).not.toHaveBeenCalled();
    expect(notifications[1]?.close).toHaveBeenCalledOnce();
    const count = sent.length;
    coordinator.setAppUpdateState(client("downloading"));
    coordinator.setAppUpdateState(client("downloaded"));
    expect(sent).toHaveLength(count);
    expect(notifications[1]?.close).toHaveBeenCalledOnce();
  });

  it("preserves user dismissal across suppression and restoration", () => {
    const { coordinator, notifications } = fixture({ focused: false });
    coordinator.beginInstallation("dismissed");
    const installed = coordinator.completeInstallation("dismissed");
    coordinator.dismiss(`${harnessOrigin}/workspace`, installed.messageId);
    coordinator.setAppUpdateState(client("downloaded"));
    coordinator.setAppUpdateState(client("failed"));
    expect(coordinator.snapshot(`${harnessOrigin}/workspace`)).toMatchObject({ visible: false });
    expect(notifications).toHaveLength(2);
  });

  it("retains a silent runtime failure and exposes it when suppression ends", () => {
    const { coordinator, notifications } = fixture({ focused: false });
    coordinator.setAppUpdateState(client("downloading"));
    coordinator.beginInstallation("failed");
    expect(coordinator.failInstallation("failed")).toMatchObject({ kind: "failed", visible: false });
    coordinator.setAppUpdateState(client("failed"));
    expect(coordinator.snapshot(`${harnessOrigin}/workspace`)).toMatchObject({ kind: "failed", visible: true });
    expect(notifications).toHaveLength(0);
  });

  it("does not let native notification close failures break suppression or client updates", () => {
    const { coordinator, notifications, sent, diagnostic } = fixture({ focused: false });
    coordinator.beginInstallation("close-failed");
    coordinator.completeInstallation("close-failed");
    vi.mocked(notifications[0]!.close).mockImplementation(() => { throw new Error("close unavailable"); });
    expect(() => coordinator.setAppUpdateState(client("downloaded"))).not.toThrow();
    expect(sent.at(-1)).toMatchObject({ visible: false });
    expect(notifications[1]?.close).toHaveBeenCalledOnce();
    expect(diagnostic).toHaveBeenCalledWith("native-notification-failed", expect.objectContaining({ error: "close unavailable" }));
  });
});

describe("runtime update notice IPC and styles", () => {
  it("maps only bounded snapshot, open, dismiss and restart handlers to the coordinator", async () => {
    const { coordinator, quit, relaunch } = fixture();
    const handlers = new Map<string, (event: { senderFrame?: { url: string } | null }, value?: unknown) => unknown>();
    registerRuntimeUpdateNoticeIpc({
      handle(channel, handler) { handlers.set(channel, handler); }
    }, coordinator);

    expect([...handlers.keys()].sort()).toEqual([
      RUNTIME_UPDATE_NOTICE_DISMISS_CHANNEL,
      RUNTIME_UPDATE_NOTICE_OPEN_CHANNEL,
      RUNTIME_UPDATE_NOTICE_RESTART_APP_CHANNEL,
      RUNTIME_UPDATE_NOTICE_RESTART_CHANNEL,
      RUNTIME_UPDATE_NOTICE_RETRY_CHANNEL,
      RUNTIME_UPDATE_NOTICE_SNAPSHOT_CHANNEL
    ].sort());
    const installing = coordinator.beginInstallation("attempt-ipc");
    expect(await handlers.get(RUNTIME_UPDATE_NOTICE_SNAPSHOT_CHANNEL)?.({ senderFrame: { url: `${harnessOrigin}/` } }))
      .toMatchObject({ messageId: installing.messageId });
    expect(await handlers.get(RUNTIME_UPDATE_NOTICE_DISMISS_CHANNEL)?.(
      { senderFrame: { url: "https://attacker.test" } },
      installing.messageId
    )).toBe(false);
    const installed = coordinator.completeInstallation("attempt-ipc");
    expect(await handlers.get(RUNTIME_UPDATE_NOTICE_RESTART_CHANNEL)?.(
      { senderFrame: { url: `${harnessOrigin}/workspace` } },
      installed.messageId
    )).toBe(true);
    expect(relaunch).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
  });

  it("inserts fixed styles only into the active Harness page", async () => {
    const insertCSS = vi.fn(async (_css: string) => "style-key");
    const target = {
      getCurrentUrl: () => `${harnessOrigin}/workspace`,
      insertCSS
    };

    await expect(installRuntimeUpdateNoticeStyles(target, harnessOrigin)).resolves.toBe(true);
    expect(insertCSS).toHaveBeenCalledOnce();
    const insertedCss = insertCSS.mock.calls[0]?.[0] ?? "";
    expect(insertedCss).toContain("#arkme-runtime-update-notice");
    expect(insertedCss).toMatch(/width:\s*fit-content;/);
    expect(insertedCss).toMatch(/max-width:\s*min\(520px,\s*calc\(100% - 32px\)\);/);

    insertCSS.mockClear();
    await expect(installRuntimeUpdateNoticeStyles({
      ...target,
      getCurrentUrl: () => "file:///Applications/arkme.app/status.html"
    }, harnessOrigin)).resolves.toBe(false);
    expect(insertCSS).not.toHaveBeenCalled();
  });
});

describe("stageRuntimeUpdateInBackground", () => {
  it("keeps the lightweight background update flow out of manual environment reload", async () => {
    const source = await readFile(path.join(process.cwd(), "src", "main.ts"), "utf8");
    const reloadStart = source.indexOf("async function reloadCurrentRuntimeEnvironment");
    const reloadEnd = source.indexOf("async function showActionError", reloadStart);

    expect(reloadStart).toBeGreaterThan(-1);
    expect(reloadEnd).toBeGreaterThan(reloadStart);
    expect(source.slice(reloadStart, reloadEnd)).not.toContain("finishRuntimeBootstrap");
    expect(source.slice(reloadStart, reloadEnd)).not.toContain("stageRuntimeUpdateInBackground");
  });

  it("emits installation and completion only after stageLatest starts a newer release install", async () => {
    const { coordinator } = fixture();
    await expect(stageRuntimeUpdateInBackground({
      attemptId: "attempt-5",
      coordinator,
      stageLatest: async progress => {
        progress({ kind: "runtime-installing", phase: "download", harnessPercent: 0, pluginPercent: 0 });
        progress({ kind: "runtime-installing", phase: "verify", harnessPercent: 100, pluginPercent: 100 });
        return "staged";
      }
    })).resolves.toBe("staged");

    expect(coordinator.snapshot(`${harnessOrigin}/workspace`)).toMatchObject({
      kind: "installed",
      visible: true
    });
  });

  it("does not show the lightweight notice when no background installation starts", async () => {
    for (const result of ["current", "stale", "bad", "deferred", "throttled", "no-active"] as const) {
      const { coordinator } = fixture();
      await expect(stageRuntimeUpdateInBackground({
        attemptId: `attempt-${result}`,
        coordinator,
        stageLatest: async () => result
      })).resolves.toBe(result);
      expect(coordinator.snapshot(`${harnessOrigin}/workspace`)).toBeNull();
    }

    const { coordinator } = fixture();
    await expect(stageRuntimeUpdateInBackground({
      attemptId: "attempt-manifest-failure",
      coordinator,
      stageLatest: async () => { throw new Error("manifest unavailable"); }
    })).rejects.toThrow("manifest unavailable");
    expect(coordinator.snapshot(`${harnessOrigin}/workspace`)).toBeNull();
  });

  it("turns a failure after installation begins into a new visible message", async () => {
    const { coordinator } = fixture();
    await expect(stageRuntimeUpdateInBackground({
      attemptId: "attempt-6",
      coordinator,
      stageLatest: async progress => {
        progress({ kind: "runtime-installing", phase: "download", harnessPercent: 1, pluginPercent: 0 });
        coordinator.dismiss(`${harnessOrigin}/workspace`, "attempt-6:installing");
        throw new Error("disk full");
      }
    })).rejects.toThrow("disk full");

    expect(coordinator.snapshot(`${harnessOrigin}/workspace`)).toMatchObject({
      messageId: "attempt-6:failed",
      kind: "failed",
      visible: true
    });
  });
});

it('rejects stale runtime restart actions while a client installation owns restart', () => {
  const { coordinator, relaunch, quit } = fixture();
  coordinator.beginInstallation('runtime-upgrade');
  const notice=coordinator.completeInstallation('runtime-upgrade');
  coordinator.setAppUpdateState({status:'installing',canAutoInstall:true});
  expect(coordinator.restart(`${harnessOrigin}/workspace`,notice.messageId)).toBe(false);
  expect(relaunch).not.toHaveBeenCalled();
  expect(quit).not.toHaveBeenCalled();
  coordinator.setAppUpdateState({status:'current',canAutoInstall:false});
  expect(coordinator.restart(`${harnessOrigin}/workspace`,notice.messageId)).toBe(true);
});

describe('runtime notice sidebar reopening', () => {
  it.each(['installing', 'installed', 'failed'] as const)('reopens dismissed %s without restarting or native notifications', kind => {
    const f = fixture();
    const handlers = new Map<string, (event: { senderFrame?: { url: string } | null }, value?: unknown) => unknown>();
    registerRuntimeUpdateNoticeIpc({ handle: (channel, handler) => { handlers.set(channel, handler); } }, f.coordinator);
    const first = f.coordinator.beginInstallation('sidebar');
    const notice = kind === 'installed' ? f.coordinator.completeInstallation('sidebar')
      : kind === 'failed' ? f.coordinator.failInstallation('sidebar') : first;
    const sender = { senderFrame: { url: harnessOrigin } };
    expect(f.coordinator.dismiss(harnessOrigin, notice.messageId)).toBe(true);
    expect(handlers.get('arkme:runtime-update-notice:open')?.(sender, notice.messageId)).toBe(true);
    expect(f.coordinator.snapshot(harnessOrigin)).toMatchObject({ kind, visible: true });
    expect(f.relaunch).not.toHaveBeenCalled();
    expect(f.quit).not.toHaveBeenCalled();
    expect(f.notifications).toHaveLength(0);
  });

  it('rejects unknown origins, stale messages and app-update suppression', () => {
    const f = fixture();
    const handlers = new Map<string, (event: { senderFrame?: { url: string } | null }, value?: unknown) => unknown>();
    registerRuntimeUpdateNoticeIpc({ handle: (channel, handler) => { handlers.set(channel, handler); } }, f.coordinator);
    const open = (url: string, id: unknown) => handlers.get('arkme:runtime-update-notice:open')?.({ senderFrame: { url } }, id);
    expect(open(harnessOrigin, 'missing')).toBe(false);
    const first = f.coordinator.beginInstallation('sidebar');
    f.coordinator.dismiss(harnessOrigin, first.messageId);
    expect(open('https://untrusted.test', first.messageId)).toBe(false);
    expect(open(harnessOrigin, 'stale')).toBe(false);
    f.coordinator.setAppUpdateState({ status: 'installing', canAutoInstall: true });
    expect(open(harnessOrigin, first.messageId)).toBe(false);
    expect(f.coordinator.snapshot(harnessOrigin)?.visible).toBe(false);
  });
});

describe("in-place runtime refresh activation", () => {
  it("refreshes in place without relaunching Electron, blocks dismiss while refreshing, and clears on success", async () => {
    const sent: unknown[] = [];
    const notificationBodies: string[] = [];
    const relaunch = vi.fn();
    const quit = vi.fn();
    let resolveRefresh!: (result: { ok: true } | { ok: false; blockedReason?: string; fallbackToRestart?: boolean }) => void;
    const refreshInPlace = vi.fn(() => new Promise<{ ok: true } | { ok: false; blockedReason?: string; fallbackToRestart?: boolean }>(resolve => {
      resolveRefresh = resolve;
    }));
    const window: RuntimeUpdateNoticeWindow = {
      getCurrentUrl: () => `${harnessOrigin}/`,
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: () => false,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      send: vi.fn((_channel, snapshot) => { sent.push(snapshot); })
    };
    const coordinator = new RuntimeUpdateNoticeCoordinator({
      getHarnessOrigin: () => harnessOrigin,
      getWindow: () => window,
      createNotification: ({ body }) => {
        notificationBodies.push(body);
        return { show: vi.fn(), close: vi.fn(), onClose: vi.fn(), onClick: vi.fn(), onFailed: vi.fn() };
      },
      relaunch,
      quit,
      canRefreshInPlace: () => true,
      refreshInPlace
    });

    coordinator.beginInstallation("inplace-1");
    const installed = coordinator.completeInstallation("inplace-1");
    expect(installed).toMatchObject({
      kind: "installed",
      activationMode: "refresh",
      visible: true
    });
    expect(notificationBodies.at(-1)).toBe("新版本已就绪，点击刷新即可生效。");

    expect(coordinator.restart(`${harnessOrigin}/`, installed.messageId)).toBe(true);
    // Double-click while refreshing is ignored, refreshing card cannot be dismissed,
    // and clicking the sidebar entry during refreshing reopens the visible progress card.
    expect(coordinator.restart(`${harnessOrigin}/`, installed.messageId)).toBe(false);
    const refreshing = coordinator.snapshot(`${harnessOrigin}/`);
    expect(refreshing).toMatchObject({ kind: "refreshing", visible: true, activationMode: "refresh" });
    expect(coordinator.dismiss(`${harnessOrigin}/`, refreshing?.messageId)).toBe(false);
    expect(coordinator.open(`${harnessOrigin}/`, refreshing?.messageId)).toBe(true);
    expect(relaunch).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(refreshInPlace).toHaveBeenCalledOnce());
    resolveRefresh({ ok: true });
    await vi.waitFor(() => expect(coordinator.snapshot(`${harnessOrigin}/`)).toBeNull());
    expect(sent.at(-1)).toBeNull();
    expect(relaunch).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
  });

  it("restores installed notice with blocked detail and allows retrying, or falls back to restart when requested", async () => {
    const relaunch = vi.fn();
    const quit = vi.fn();
    const refreshInPlace = vi.fn()
      .mockResolvedValueOnce({ ok: false, blockedReason: "请先结束当前通话后再刷新" })
      .mockResolvedValueOnce({ ok: false, fallbackToRestart: true });
    const window: RuntimeUpdateNoticeWindow = {
      getCurrentUrl: () => `${harnessOrigin}/`,
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: () => true,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      send: vi.fn()
    };
    const coordinator = new RuntimeUpdateNoticeCoordinator({
      getHarnessOrigin: () => harnessOrigin,
      getWindow: () => window,
      createNotification: () => undefined,
      relaunch,
      quit,
      canRefreshInPlace: () => true,
      refreshInPlace
    });

    coordinator.beginInstallation("inplace-2");
    const installed = coordinator.completeInstallation("inplace-2");
    expect(coordinator.restart(`${harnessOrigin}/`, installed.messageId)).toBe(true);

    await vi.waitFor(() => expect(coordinator.snapshot(`${harnessOrigin}/`)).toMatchObject({
      kind: "installed",
      messageId: installed.messageId,
      activationMode: "refresh",
      detail: "请先结束当前通话后再刷新",
      visible: true
    }));
    expect(relaunch).not.toHaveBeenCalled();

    // User can retry immediately after resolving the blocker.
    expect(coordinator.restart(`${harnessOrigin}/`, installed.messageId)).toBe(true);
    await vi.waitFor(() => expect(relaunch).toHaveBeenCalledOnce());
    expect(quit).toHaveBeenCalledOnce();
  });

  it("transitions to failed notice with explicit detail when in-place refresh rolls back", async () => {
    const relaunch = vi.fn();
    const quit = vi.fn();
    const diagnostics: Array<{ event: string; error: string | undefined }> = [];
    const window: RuntimeUpdateNoticeWindow = {
      getCurrentUrl: () => `${harnessOrigin}/`,
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: () => true,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      send: vi.fn()
    };
    const coordinator = new RuntimeUpdateNoticeCoordinator({
      getHarnessOrigin: () => harnessOrigin,
      getWindow: () => window,
      createNotification: () => undefined,
      relaunch,
      quit,
      canRefreshInPlace: () => true,
      diagnostic: (event, details) => { diagnostics.push({ event, error: details.error }); },
      refreshInPlace: async () => ({
        ok: false,
        outcome: "rolled-back",
        detail: "新版本校验失败，已自动回退到当前版本。"
      })
    });

    coordinator.beginInstallation("inplace-rb");
    const installed = coordinator.completeInstallation("inplace-rb");
    expect(coordinator.restart(`${harnessOrigin}/`, installed.messageId)).toBe(true);

    await vi.waitFor(() => expect(coordinator.snapshot(`${harnessOrigin}/`)).toMatchObject({
      kind: "failed",
      visible: true,
      detail: "新版本校验失败，已自动回退到当前版本。"
    }));
    expect(diagnostics).toContainEqual({
      event: "refresh-rolled-back",
      error: "新版本校验失败，已自动回退到当前版本。"
    });
    expect(relaunch).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
  });

  it("wires in-place refresh orchestrator, strict stop barriers, and page-state IPC in main.ts without app.relaunch", async () => {
    const source = await readFile(path.join(process.cwd(), "src", "main.ts"), "utf8");
    const fnStart = source.indexOf("function applyStagedRuntimeInPlace");
    const fnEnd = source.indexOf("function cancelBackgroundDshHarnessInstall", fnStart);
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const body = source.slice(fnStart, fnEnd);
    expect(body).toContain("executeInPlaceRuntimeRefresh");
    expect(body).toContain("stopDshEngineStrictForRefresh");
    expect(body).toContain("stopStandaloneCoreStrictForRefresh");
    expect(body).toContain("conversationWindows.size > 0");
    expect(body).toContain("longArticleWindows.size > 0");
    expect(body).toContain("callWindow.isVisible()");
    expect(body).toContain("rendererRuntimePageState");
    expect(body).toContain("assertPreviousHarnessExited");
    expect(body).toContain("validateProbationAlways: true");
    expect(body).not.toContain("app.relaunch");
    expect(body).not.toContain("app.quit");
    expect(source).toContain("RUNTIME_UPDATE_NOTICE_PAGE_STATE_CHANNEL");
    expect(source).toContain("supportsInPlaceRefresh === true");
  });

  it("forces restart activation for known-broken source plugin versions (3.0.118/3.0.119) and remote restartOnly policy", async () => {
    const relaunch = vi.fn();
    const quit = vi.fn();
    const refreshInPlace = vi.fn(async () => ({ ok: true as const }));
    let activePluginVersion = "3.0.119";
    let remotePolicy: { version: 1; revision: number; mode: "auto" | "restartOnly"; denySourcePluginVersions?: string[] } | undefined;
    const sent: unknown[] = [];
    const window: RuntimeUpdateNoticeWindow = {
      getCurrentUrl: () => `${harnessOrigin}/`,
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: () => true,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      send: vi.fn((_ch, snapshot) => { sent.push(snapshot); })
    };
    const coordinator = new RuntimeUpdateNoticeCoordinator({
      getHarnessOrigin: () => harnessOrigin,
      getWindow: () => window,
      createNotification: () => undefined,
      relaunch,
      quit,
      canRefreshInPlace: () => true,
      refreshInPlace,
      getActivePluginVersion: () => activePluginVersion,
      getRefreshPolicy: () => remotePolicy
    });

    coordinator.beginInstallation("broken-119");
    const installed = coordinator.completeInstallation("broken-119");
    expect(installed.activationMode).toBe("restart");

    // Switching to fixed 3.0.120 restores refresh mode, then remote restartOnly tightens it live without redownload.
    activePluginVersion = "3.0.120";
    coordinator.recomputeActivationPolicy();
    expect(coordinator.snapshot(`${harnessOrigin}/`)?.activationMode).toBe("refresh");

    remotePolicy = { version: 1, revision: 1, mode: "restartOnly" };
    coordinator.recomputeActivationPolicy();
    expect(coordinator.snapshot(`${harnessOrigin}/`)?.activationMode).toBe("restart");

    expect(coordinator.restart(`${harnessOrigin}/`, installed.messageId)).toBe(true);
    expect(refreshInPlace).not.toHaveBeenCalled();
    expect(relaunch).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
  });

  it("escalates active-request blocks to restartFallbackAvailable on 1st hit and restart primary on 2nd hit, while never escalating safety-gate blocks", async () => {
    const relaunch = vi.fn();
    const quit = vi.fn();
    const prepareSafeRestart = vi.fn<() => Promise<{ ok: true } | { ok: false; blockedReason: string }>>();
    const refreshInPlace = vi.fn()
      .mockResolvedValueOnce({
        ok: false as const,
        outcome: "blocked" as const,
        blockedKind: "safety-gate" as const,
        blockedReason: "正在进行本地录音或保存，请完成后再刷新"
      })
      .mockResolvedValueOnce({
        ok: false as const,
        outcome: "blocked" as const,
        blockedKind: "active-request" as const,
        blockedReason: "正在进行本地请求处理，请完成后再刷新"
      })
      .mockResolvedValueOnce({
        ok: false as const,
        outcome: "blocked" as const,
        blockedKind: "active-request" as const,
        blockedReason: "正在进行本地请求处理，请完成后再刷新"
      });
    const window: RuntimeUpdateNoticeWindow = {
      getCurrentUrl: () => `${harnessOrigin}/`,
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: () => true,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      send: vi.fn()
    };
    const coordinator = new RuntimeUpdateNoticeCoordinator({
      getHarnessOrigin: () => harnessOrigin,
      getWindow: () => window,
      createNotification: () => undefined,
      relaunch,
      quit,
      canRefreshInPlace: () => true,
      refreshInPlace,
      getActivePluginVersion: () => "3.0.120",
      prepareSafeRestart
    });

    coordinator.beginInstallation("escalate-1");
    const installed = coordinator.completeInstallation("escalate-1");

    // 1. Safety-gate block MUST NOT unlock restartFallbackAvailable or escalate activationMode.
    expect(coordinator.restart(`${harnessOrigin}/`, installed.messageId)).toBe(true);
    await vi.waitFor(() => expect(coordinator.snapshot(`${harnessOrigin}/`)).toMatchObject({
      kind: "installed",
      activationMode: "refresh",
      detail: "正在进行本地录音或保存，请完成后再刷新"
    }));
    expect(coordinator.snapshot(`${harnessOrigin}/`)?.restartFallbackAvailable).toBeUndefined();
    expect(coordinator.restartApp(`${harnessOrigin}/`, installed.messageId)).toBe(false);

    // 2. First active-request block exposes restartFallbackAvailable while keeping retry refresh possible.
    expect(coordinator.restart(`${harnessOrigin}/`, installed.messageId)).toBe(true);
    await vi.waitFor(() => expect(coordinator.snapshot(`${harnessOrigin}/`)).toMatchObject({
      kind: "installed",
      activationMode: "refresh",
      restartFallbackAvailable: true,
      detail: "正在进行本地请求处理，请完成后再刷新"
    }));

    // Explicit restartApp still enforces prepareSafeRestart (e.g. blocks if recording started in the meantime).
    prepareSafeRestart.mockResolvedValueOnce({ ok: false, blockedReason: "正在进行本地录音或保存，请完成后再重启更新" });
    expect(coordinator.restartApp(`${harnessOrigin}/`, installed.messageId)).toBe(true);
    await vi.waitFor(() => expect(coordinator.snapshot(`${harnessOrigin}/`)?.detail).toBe("正在进行本地录音或保存，请完成后再重启更新"));
    expect(relaunch).not.toHaveBeenCalled();

    // 3. Second active-request block escalates primary activationMode directly to "restart".
    expect(coordinator.restart(`${harnessOrigin}/`, installed.messageId)).toBe(true);
    await vi.waitFor(() => expect(coordinator.snapshot(`${harnessOrigin}/`)).toMatchObject({
      kind: "installed",
      activationMode: "restart",
      detail: "正在进行本地请求处理，请完成后再刷新"
    }));

    // User clicks escalated restart -> prepareSafeRestart succeeds -> relaunch + quit!
    prepareSafeRestart.mockResolvedValueOnce({ ok: true });
    expect(coordinator.restart(`${harnessOrigin}/`, installed.messageId)).toBe(true);
    await vi.waitFor(() => expect(relaunch).toHaveBeenCalledOnce());
    expect(quit).toHaveBeenCalledOnce();
  });

  it("marks transient network staging failures retryable and triggers retryInstallation on validated retry()", async () => {
    const retryInstallation = vi.fn();
    const { coordinator } = fixture();
    const retryCoordinator = new RuntimeUpdateNoticeCoordinator({
      getHarnessOrigin: () => harnessOrigin,
      getWindow: () => null,
      createNotification: () => undefined,
      relaunch: vi.fn(),
      quit: vi.fn(),
      retryInstallation
    });
    await expect(stageRuntimeUpdateInBackground({
      attemptId: "net-fail",
      coordinator: retryCoordinator,
      stageLatest: async progress => {
        progress({ kind: "runtime-installing", phase: "download", harnessPercent: 0, pluginPercent: 30 });
        throw new Error("network timeout");
      }
    })).rejects.toThrow("network timeout");

    const failed = retryCoordinator.snapshot(`${harnessOrigin}/`);
    expect(failed).toMatchObject({
      kind: "failed",
      retryable: true,
      visible: true
    });
    expect(retryCoordinator.retry("https://evil.test", failed!.messageId)).toBe(false);
    expect(retryCoordinator.retry(`${harnessOrigin}/`, "wrong-id")).toBe(false);
    expect(retryCoordinator.retry(`${harnessOrigin}/`, failed!.messageId)).toBe(true);
    expect(retryInstallation).toHaveBeenCalledOnce();
    expect(coordinator.retry(`${harnessOrigin}/`, "nonexistent")).toBe(false);
  });

  it("releases restart guard and restores installed notice if suppressed by app update during fallbackToRestart", async () => {
    let resolvePrepare!: (result: { ok: true; releaseGuard: () => void }) => void;
    const releaseGuard = vi.fn();
    const relaunch = vi.fn();
    const quit = vi.fn();
    const coordinator = new RuntimeUpdateNoticeCoordinator({
      getHarnessOrigin: () => harnessOrigin,
      getWindow: () => null,
      createNotification: () => undefined,
      relaunch,
      quit,
      canRefreshInPlace: () => true,
      refreshInPlace: async () => ({ ok: false, outcome: "blocked", fallbackToRestart: true }),
      prepareSafeRestart: () => new Promise(resolve => { resolvePrepare = resolve; })
    });

    coordinator.beginInstallation("suppressed-fallback");
    const installed = coordinator.completeInstallation("suppressed-fallback");
    expect(coordinator.restart(`${harnessOrigin}/`, installed.messageId)).toBe(true);
    await vi.waitFor(() => expect(resolvePrepare).toBeTypeOf("function"));

    coordinator.setAppUpdateState({
      status: "installing",
      canAutoInstall: true
    });
    resolvePrepare({ ok: true, releaseGuard });
    await vi.waitFor(() => expect(releaseGuard).toHaveBeenCalledOnce());
    expect(relaunch).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();

    coordinator.setAppUpdateState({
      status: "idle",
      canAutoInstall: false
    });
    expect(coordinator.snapshot(`${harnessOrigin}/`)).toMatchObject({
      kind: "installed",
      visible: true
    });
  });
});
