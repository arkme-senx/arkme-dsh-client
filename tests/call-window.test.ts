import { readFile } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

const ipcHandleMap = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
const ipcOnMap = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
const createdViewContents: Array<{
  listeners: Map<string, (...args: unknown[]) => void>;
  id: number;
  isDestroyed: () => boolean;
  setWindowOpenHandler: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  loadURL: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}> = [];

const createdWindows: Array<{
  listeners: Map<string, Array<(...args: unknown[]) => void>>;
  visible: boolean;
  minimized: boolean;
  destroyed: boolean;
  fullscreen: boolean;
  emit: (event: string, ...args: unknown[]) => void;
  show: ReturnType<typeof vi.fn>;
  hide: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
}> = [];

vi.mock("electron", () => ({
  BrowserWindow: class {
    listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    visible = false;
    minimized = false;
    destroyed = false;
    fullscreen = false;
    contentView = { addChildView: vi.fn() };
    constructor() {
      createdWindows.push(this);
    }
    emit(event: string, ...args: unknown[]) {
      for (const listener of this.listeners.get(event) ?? []) listener(...args);
    }
    on = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
    });
    setMenu = vi.fn();
    getContentSize = vi.fn(() => [960, 640]);
    isFullScreen = vi.fn(() => this.fullscreen);
    setFullScreen = vi.fn((v: boolean) => { this.fullscreen = v; });
    getNormalBounds = vi.fn(() => ({ x: 0, y: 0, width: 960, height: 640 }));
    setSize = vi.fn();
    setBounds = vi.fn();
    isVisible = vi.fn(() => this.visible);
    isMinimized = vi.fn(() => this.minimized);
    isDestroyed = vi.fn(() => this.destroyed);
    show = vi.fn(() => {
      this.visible = true;
      this.emit("show");
    });
    hide = vi.fn(() => {
      this.visible = false;
      this.emit("hide");
    });
    destroy = vi.fn(() => {
      this.visible = false;
      this.destroyed = true;
      this.emit("closed");
    });
  },
  powerSaveBlocker: {
    start: vi.fn(() => 1),
    stop: vi.fn(),
    isStarted: vi.fn(() => false),
  },
  WebContentsView: class {
    webContents: (typeof createdViewContents)[number];
    constructor() {
      const listeners = new Map<string, (...args: unknown[]) => void>();
      this.webContents = {
        listeners,
        id: 500 + createdViewContents.length,
        isDestroyed: () => false,
        setWindowOpenHandler: vi.fn(),
        on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
          listeners.set(event, listener);
        }),
        loadURL: vi.fn(async () => undefined),
        send: vi.fn(),
        close: vi.fn(),
        focus: vi.fn(),
      } as unknown as (typeof createdViewContents)[number];
      createdViewContents.push(this.webContents);
    }
    setBackgroundColor = vi.fn();
    setBounds = vi.fn();
  },
  systemPreferences: {
    getMediaAccessStatus: vi.fn(() => "denied"),
    askForMediaAccess: vi.fn(async () => false),
  },
  ipcMain: {
    handle: vi.fn((channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandleMap.set(channel, listener);
    }),
    on: vi.fn((channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcOnMap.set(channel, listener);
    }),
  },
}));

import { installCallWindow, resolveNativeCallMediaPermissions } from "../src/call-window.js";

describe("resolveNativeCallMediaPermissions", () => {
  it("prompts sequentially on macOS when status is not-determined and reports updated TCC state", async () => {
    const order: string[] = [];
    const status: Record<"camera" | "microphone", string> = {
      microphone: "not-determined",
      camera: "not-determined",
    };
    const result = await resolveNativeCallMediaPermissions(
      { camera: true, microphone: true },
      {
        platform: "darwin",
        mediaAccess: {
          getMediaAccessStatus(kind) {
            return status[kind];
          },
          async askForMediaAccess(kind) {
            order.push(kind);
            status[kind] = kind === "microphone" ? "granted" : "denied";
            return status[kind] === "granted";
          },
        },
      },
    );

    expect(order).toEqual(["microphone", "camera"]);
    expect(result).toEqual({
      supported: true,
      platform: "darwin",
      microphoneStatus: "granted",
      microphoneGranted: true,
      cameraStatus: "denied",
      cameraGranted: false,
    });
  });

  it("does not prompt when macOS TCC status is already determined or not requested", async () => {
    const ask = vi.fn(async () => true);
    const result = await resolveNativeCallMediaPermissions(
      { camera: true, microphone: false },
      {
        platform: "darwin",
        mediaAccess: {
          getMediaAccessStatus: () => "restricted",
          askForMediaAccess: ask,
        },
      },
    );

    expect(ask).not.toHaveBeenCalled();
    expect(result).toEqual({
      supported: true,
      platform: "darwin",
      microphoneStatus: "not-requested",
      microphoneGranted: true,
      cameraStatus: "restricted",
      cameraGranted: false,
    });
  });

  it("returns supported=false on non-macOS platforms", async () => {
    const result = await resolveNativeCallMediaPermissions(
      { camera: true, microphone: true },
      { platform: "win32" },
    );
    expect(result).toEqual({ supported: false, platform: "win32" });
  });
});

describe("installCallWindow native media permissions IPC", () => {
  it("authorizes only the trusted main Harness frame and logs sanitized diagnostics", async () => {
    ipcHandleMap.clear();
    ipcOnMap.clear();
    const mainFrame = { url: "http://127.0.0.1:41234/chat/private/21" };
    const mainWebContents = { mainFrame, send: vi.fn() };
    const mainWindow = { webContents: mainWebContents, isDestroyed: () => false };
    const onDiagnostic = vi.fn();

    installCallWindow({
      main: () => mainWindow as never,
      origin: () => "http://127.0.0.1:41234",
      preload: "/tmp/call-preload.cjs",
      onDiagnostic,
      mediaAccess: {
        getMediaAccessStatus: () => "granted",
        askForMediaAccess: async () => true,
      },
    });

    const handler = ipcHandleMap.get("arkme-call:request-media-permissions");
    expect(handler).toBeTypeOf("function");

    const untrusted = await handler!(
      { sender: mainWebContents, senderFrame: { url: "https://evil.example/call" } },
      { camera: true, microphone: true },
    );
    expect(untrusted).toEqual({ supported: false, platform: process.platform });

    const trusted = await handler!(
      { sender: mainWebContents, senderFrame: mainFrame },
      { camera: true, microphone: true },
    );
    if (process.platform === "darwin") {
      expect(trusted).toEqual({
        supported: true,
        platform: "darwin",
        cameraStatus: "granted",
        cameraGranted: true,
        microphoneStatus: "granted",
        microphoneGranted: true,
      });
    }
    expect(onDiagnostic).toHaveBeenCalledWith(
      "call-window-media-permissions",
      expect.objectContaining({ cameraRequested: true, microphoneRequested: true }),
    );
  });

  it("serializes concurrent IPC media permission requests so macOS TCC prompts never overlap and recovers from errors", async () => {
    if (process.platform !== "darwin") return;
    ipcHandleMap.clear();
    ipcOnMap.clear();
    const mainFrame = { url: "http://127.0.0.1:41234/chat/private/21" };
    const mainWebContents = { mainFrame, send: vi.fn() };
    const mainWindow = { webContents: mainWebContents, isDestroyed: () => false };

    let cameraStatus = "not-determined";
    const askOrder: string[] = [];
    let releaseFirstAsk!: () => void;
    const firstAskGate = new Promise<void>(resolve => { releaseFirstAsk = resolve; });

    installCallWindow({
      main: () => mainWindow as never,
      origin: () => "http://127.0.0.1:41234",
      preload: "/tmp/call-preload.cjs",
      mediaAccess: {
        getMediaAccessStatus(kind) {
          return kind === "camera" ? cameraStatus : "granted";
        },
        async askForMediaAccess(kind) {
          askOrder.push(kind);
          if (askOrder.length === 1) {
            await firstAskGate;
            cameraStatus = "granted";
            return true;
          }
          throw new Error("unexpected second prompt");
        },
      },
    });

    const handler = ipcHandleMap.get("arkme-call:request-media-permissions")!;
    const req1 = handler({ sender: mainWebContents, senderFrame: mainFrame }, { camera: true, microphone: false });
    const req2 = handler({ sender: mainWebContents, senderFrame: mainFrame }, { camera: true, microphone: false });

    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(askOrder).toEqual(["camera"]);

    releaseFirstAsk();
    const [res1, res2] = await Promise.all([req1, req2]);
    expect(askOrder).toEqual(["camera"]);
    expect(res1).toMatchObject({ supported: true, cameraGranted: true, cameraStatus: "granted" });
    expect(res2).toMatchObject({ supported: true, cameraGranted: true, cameraStatus: "granted" });

    // Also verify queue recovers cleanly if an earlier queued task throws from getMediaAccessStatus.
    let shouldThrow = true;
    installCallWindow({
      main: () => mainWindow as never,
      origin: () => "http://127.0.0.1:41234",
      preload: "/tmp/call-preload.cjs",
      mediaAccess: {
        getMediaAccessStatus() {
          if (shouldThrow) {
            shouldThrow = false;
            throw new Error("transient tcc error");
          }
          return "granted";
        },
        askForMediaAccess: async () => true,
      },
    });
    const recoveringHandler = ipcHandleMap.get("arkme-call:request-media-permissions")!;
    await expect(recoveringHandler({ sender: mainWebContents, senderFrame: mainFrame }, { camera: true, microphone: false })).rejects.toThrow(/transient tcc error/);
    await expect(recoveringHandler({ sender: mainWebContents, senderFrame: mainFrame }, { camera: true, microphone: false })).resolves.toMatchObject({
      supported: true,
      cameraGranted: true,
      cameraStatus: "granted",
    });
  });

  it("aborts camera TCC prompt when origin changes or main window closes while microphone prompt is awaiting", async () => {
    if (process.platform !== "darwin") return;
    ipcHandleMap.clear();
    ipcOnMap.clear();
    let currentOrigin: string | null = "http://127.0.0.1:41234";
    const mainFrame = { url: "http://127.0.0.1:41234/chat/private/21" };
    const mainWebContents = { mainFrame, send: vi.fn(), isDestroyed: () => false };
    const mainWindow = { webContents: mainWebContents, isDestroyed: () => false };

    const asked: string[] = [];
    let releaseMic!: () => void;
    const micGate = new Promise<void>(resolve => { releaseMic = resolve; });

    installCallWindow({
      main: () => mainWindow as never,
      origin: () => currentOrigin,
      preload: "/tmp/call-preload.cjs",
      mediaAccess: {
        getMediaAccessStatus: () => "not-determined",
        async askForMediaAccess(kind) {
          asked.push(kind);
          if (kind === "microphone") await micGate;
          return true;
        },
      },
    });

    const handler = ipcHandleMap.get("arkme-call:request-media-permissions")!;
    const req = handler({ sender: mainWebContents, senderFrame: mainFrame }, { camera: true, microphone: true });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(asked).toEqual(["microphone"]);

    // Simulate Harness restart / account switch clearing active origin mid-prompt.
    currentOrigin = null;
    releaseMic();
    const res = await req;
    expect(asked).toEqual(["microphone"]);
    expect(res).toEqual({ supported: false, platform: "darwin" });
  });

  it("aborts camera TCC prompt and queued requests when dispose() or main-frame navigation fires even with unchanged origin", async () => {
    if (process.platform !== "darwin") return;
    ipcHandleMap.clear();
    ipcOnMap.clear();
    const mainFrame = { url: "http://127.0.0.1:41234/chat/private/21" };
    const senderListeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const mainWebContents = {
      mainFrame,
      send: vi.fn(),
      isDestroyed: () => false,
      on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
        const set = senderListeners.get(event) ?? new Set();
        set.add(fn);
        senderListeners.set(event, set);
      }),
      removeListener: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
        senderListeners.get(event)?.delete(fn);
      }),
    };
    const mainWindow = { webContents: mainWebContents, isDestroyed: () => false };

    const asked: string[] = [];
    let releaseMic!: () => void;
    const micGate = new Promise<void>(resolve => { releaseMic = resolve; });

    const callWindow = installCallWindow({
      main: () => mainWindow as never,
      origin: () => "http://127.0.0.1:41234",
      preload: "/tmp/call-preload.cjs",
      mediaAccess: {
        getMediaAccessStatus: () => "not-determined",
        async askForMediaAccess(kind) {
          asked.push(kind);
          if (kind === "microphone" && asked.length === 1) await micGate;
          return true;
        },
      },
    });

    const handler = ipcHandleMap.get("arkme-call:request-media-permissions")!;
    const req1 = handler({ sender: mainWebContents, senderFrame: mainFrame }, { camera: true, microphone: true });
    const req2Queued = handler({ sender: mainWebContents, senderFrame: mainFrame }, { camera: true, microphone: false });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(asked).toEqual(["microphone"]);

    // Origin stays identical, but callWindow.dispose() runs (e.g. main-frame navigation / teardown).
    callWindow.dispose();
    releaseMic();
    const [res1, res2] = await Promise.all([req1, req2Queued]);
    expect(asked).toEqual(["microphone"]);
    expect(res1).toEqual({ supported: false, platform: "darwin" });
    expect(res2).toEqual({ supported: false, platform: "darwin" });

    // Also verify non-in-place did-start-navigation aborts even without dispose().
    const askedNav: string[] = [];
    let releaseMicNav!: () => void;
    const micNavGate = new Promise<void>(resolve => { releaseMicNav = resolve; });
    installCallWindow({
      main: () => mainWindow as never,
      origin: () => "http://127.0.0.1:41234",
      preload: "/tmp/call-preload.cjs",
      mediaAccess: {
        getMediaAccessStatus: () => "not-determined",
        async askForMediaAccess(kind) {
          askedNav.push(kind);
          if (kind === "microphone") await micNavGate;
          return true;
        },
      },
    });
    const navHandler = ipcHandleMap.get("arkme-call:request-media-permissions")!;
    const navReq = navHandler({ sender: mainWebContents, senderFrame: mainFrame }, { camera: true, microphone: true });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(askedNav).toEqual(["microphone"]);
    for (const fn of [...(senderListeners.get("did-start-navigation") ?? [])]) {
      fn({}, "http://127.0.0.1:41234/settings", false, true);
    }
    releaseMicNav();
    const navRes = await navReq;
    expect(askedNav).toEqual(["microphone"]);
    expect(navRes).toEqual({ supported: false, platform: "darwin" });
  });

  it("redacts Bearer tokens, query secrets, embedded data URLs, and sourceId query strings on console-message", () => {
    ipcHandleMap.clear();
    ipcOnMap.clear();
    createdViewContents.length = 0;
    const mainFrame = { url: "http://127.0.0.1:41234/chat/private/21" };
    const mainWebContents = { mainFrame, session: {}, send: vi.fn() };
    const mainWindow = { webContents: mainWebContents, isDestroyed: () => false };
    const onDiagnostic = vi.fn();

    installCallWindow({
      main: () => mainWindow as never,
      origin: () => "http://127.0.0.1:41234",
      preload: "/tmp/call-preload.cjs",
      onDiagnostic,
    });

    const syncHandler = ipcOnMap.get("arkme-call:sync")!;
    syncHandler(
      { sender: mainWebContents, senderFrame: mainFrame },
      "call-redact-1",
      "/arkme-self/api/call",
      false,
      false,
      false,
      "",
    );

    const viewContents = createdViewContents[0]!;
    const consoleListener = viewContents.listeners.get("console-message");
    expect(consoleListener).toBeTypeOf("function");
    expect(consoleListener!.length).toBe(1);

    consoleListener!({
      level: "error",
      lineNumber: 42,
      sourceId: "http://127.0.0.1:41234/arkme-self/api/call/bundle.js?token=SECRET_Q&userSig=SIG_Q#frag",
      message: "[DesktopCallDiag] auth Authorization: Basic QWxhZGRpbjpvcGVu digest Authorization: Digest username=\"Mufasa\", realm=\"host\", nonce=\"dcd98b\", response=\"6629fae49393\" json={\"authorization\":\"Digest username=\\\"Mufasa\\\", response=\\\"9999\\\"\"} url=https://api.example/x?userSig=SIG_BODY svg=data:image/svg+xml;charset=utf-8,%3Csvg%3E img=DATA:IMAGE/PNG;charset=utf-8;base64,QUFBQQ==",
    });

    expect(onDiagnostic).toHaveBeenCalledWith("call-window-console", expect.objectContaining({
      callId: "call-redact-1",
      level: "error",
      line: 42,
      sourceId: "http://127.0.0.1:41234/arkme-self/api/call/bundle.js",
    }));
    const diagPayload = onDiagnostic.mock.calls.find(([label]) => label === "call-window-console")![1] as {
      message: string;
      sourceId: string;
    };
    expect(diagPayload.sourceId).not.toContain("SECRET_Q");
    expect(diagPayload.sourceId).not.toContain("SIG_Q");
    expect(diagPayload.message).not.toContain("QWxhZGRpbjpvcGVu");
    expect(diagPayload.message).not.toContain("Mufasa");
    expect(diagPayload.message).not.toContain("dcd98b");
    expect(diagPayload.message).not.toContain("6629fae49393");
    expect(diagPayload.message).not.toContain("9999");
    expect(diagPayload.message).not.toContain("SIG_BODY");
    expect(diagPayload.message).not.toContain("%3Csvg%3E");
    expect(diagPayload.message).not.toContain("QUFBQQ==");
    expect(diagPayload.message).toContain("[redacted]");
    expect(diagPayload.message).toContain("[redacted-data-url]");

    // Malformed semicolon-heavy data:image without comma must stay strictly linear (no ReDoS).
    const started = performance.now();
    consoleListener!({
      level: "error",
      lineNumber: 2,
      sourceId: "http://127.0.0.1:41234/arkme-self/api/call/bundle.js",
      message: `[DesktopCallDiag] malformed data:image/png${";".repeat(200)}`,
    });
    expect(performance.now() - started).toBeLessThan(100);

    // Non-HTTP data: sourceId must also be redacted rather than leaking base64 payload.
    consoleListener!({
      level: "error",
      lineNumber: 1,
      sourceId: "data:image/png;base64,LEAKED_SOURCE_IMG",
      message: "[DesktopCall] data source check",
    });
    const dataSourceDiag = onDiagnostic.mock.calls.at(-1)![1] as { sourceId: string };
    expect(dataSourceDiag.sourceId).toBe("[redacted-source]");
    expect(dataSourceDiag.sourceId).not.toContain("LEAKED_SOURCE_IMG");
  });
});

describe("call-preload transport sanitization", () => {
  it("forwards sanitized detail on diag events while stripping secrets and avatar data URLs", async () => {
    const source = await readFile(path.join(process.cwd(), "src", "call-preload.cts"), "utf8");
    const compiled = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exposed: Record<string, unknown> = {};
    const sent: Array<{ channel: string; payload: string }> = [];
    vm.runInNewContext(compiled, {
      exports: {},
      module: { exports: {} },
      document: { getElementById: () => null },
      require: (spec: string) => {
        if (spec !== "electron") throw new Error(`Unexpected require: ${spec}`);
        return {
          contextBridge: { exposeInMainWorld: (name: string, val: unknown) => { exposed[name] = val; } },
          ipcRenderer: {
            on: vi.fn(),
            send: (channel: string, payload: string) => { sent.push({ channel, payload }); },
          },
        };
      },
    });

    const transport = exposed.arkmeCallTransport as { emit(message: string): void };
    transport.emit(JSON.stringify({
      type: "diag",
      label: "ensure_local_media_active Authorization: Basic LABEL_SECRET",
      reason: "data:image/png;base64,REASON_IMG",
      message: "Authorization: Digest username=\"Mufasa\", realm=\"host\", nonce=\"abc\", response=\"deadbeef\"",
      statusText: "https://api.example/s?token=STATUS_SECRET",
      detail: {
        isTimeout: true,
        userSig: "SECRET_SIG_123",
        avatar: "data:image/png;base64,AAAA",
        nested: {
          preview: "prefix data:image/svg+xml;charset=utf-8,%3Csvg%3E suffix",
          authHeader: "Authorization: Bearer TOP_SECRET_JWT",
          basicHeader: "Authorization: Basic QWxhZGRpbjpvcGVu",
          digestHeader: "Authorization: Digest username=\"Alice\", nonce=\"n1\", response=\"resp99\"",
          endpoint: "https://api.example/call?token=URL_SECRET_99&userSig=SIG_99",
          malformed: `data:image/png${";".repeat(200)}`,
          reason: "camera_open_timeout",
        },
      },
    }));
    transport.emit(JSON.stringify({
      type: "media_tainted",
      reason: "camera_open_timeout",
      message: "openCamera timeout after 4000ms",
      detail: { shouldNotLeakOnNonDiag: true },
    }));

    expect(sent).toHaveLength(2);
    const diagPayload = JSON.parse(sent[0]!.payload);
    expect(diagPayload).toMatchObject({
      type: "diag",
      label: "ensure_local_media_active Authorization: [redacted]",
      reason: "[redacted-data-url]",
      message: "Authorization: [redacted]",
      statusText: "https://api.example/s?token=[redacted]",
      detail: {
        isTimeout: true,
        userSig: "[redacted]",
        avatar: "[redacted]",
        nested: {
          preview: "prefix [redacted-data-url] suffix",
          authHeader: "Authorization: [redacted]",
          basicHeader: "Authorization: [redacted]",
          digestHeader: "Authorization: [redacted]",
          endpoint: "https://api.example/call?token=[redacted]&userSig=[redacted]",
          reason: "camera_open_timeout",
        },
      },
    });
    expect(sent[0]!.payload).not.toContain("LABEL_SECRET");
    expect(sent[0]!.payload).not.toContain("REASON_IMG");
    expect(sent[0]!.payload).not.toContain("Mufasa");
    expect(sent[0]!.payload).not.toContain("deadbeef");
    expect(sent[0]!.payload).not.toContain("STATUS_SECRET");
    expect(sent[0]!.payload).not.toContain("TOP_SECRET_JWT");
    expect(sent[0]!.payload).not.toContain("QWxhZGRpbjpvcGVu");
    expect(sent[0]!.payload).not.toContain("Alice");
    expect(sent[0]!.payload).not.toContain("resp99");
    expect(sent[0]!.payload).not.toContain("URL_SECRET_99");
    expect(sent[0]!.payload).not.toContain("SIG_99");
    expect(sent[0]!.payload).not.toContain("%3Csvg%3E");
    const taintedPayload = JSON.parse(sent[1]!.payload);
    expect(taintedPayload).toEqual({
      type: "media_tainted",
      reason: "camera_open_timeout",
      message: "openCamera timeout after 4000ms",
    });
  });

  it("exposes frozen arkmeCallWindow.requestMediaPermissions on top-level preload", async () => {
    const source = await readFile(path.join(process.cwd(), "src", "preload.cts"), "utf8");
    const compiled = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exposed: Record<string, unknown> = {};
    const invokeCalls: Array<{ channel: string; args: unknown[] }> = [];
    const win: Record<string, unknown> = { addEventListener: () => {} };
    win.top = win;
    vm.runInNewContext(compiled, {
      crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000001" },
      Date,
      document: {
        readyState: "complete",
        documentElement: { append: () => {} },
        createElement: () => ({ setAttribute: () => {}, addEventListener: () => {}, append: () => {} }),
        getElementById: () => null,
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      window: win,
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      Notification: { permission: "default", requestPermission: async () => "granted" },
      exports: {},
      module: { exports: {} },
      navigator: { userActivation: { isActive: false } },
      process: { platform: "darwin" },
      require: (spec: string) => {
        if (spec !== "electron") throw new Error(`Unexpected require: ${spec}`);
        return {
          contextBridge: { exposeInMainWorld: (name: string, val: unknown) => { exposed[name] = val; } },
          ipcRenderer: {
            invoke: async (channel: string, ...args: unknown[]) => {
              invokeCalls.push({ channel, args });
              return { supported: true, platform: "darwin", cameraGranted: true, microphoneGranted: true };
            },
            on: () => {},
            removeListener: () => {},
            send: () => {},
            sendSync: (channel: string) => {
              if (channel === "arkme-desktop:presentation-preferences") return { ok: true, value: {} };
              if (channel === "arkme-desktop:attention-capabilities") return { schemaVersion: 1, notificationShow: true, notificationPermission: "default", badgeMode: "dot" };
              return null;
            },
          },
        };
      },
    });

    const bridge = exposed.arkmeCallWindow as {
      requestMediaPermissions(req: { camera?: boolean; microphone?: boolean }): Promise<unknown>;
    };
    expect(bridge).toBeDefined();
    expect(Object.isFrozen(bridge)).toBe(true);
    await bridge.requestMediaPermissions({ camera: true, microphone: true });
    expect(invokeCalls).toContainEqual({
      channel: "arkme-call:request-media-permissions",
      args: [{ camera: true, microphone: true }],
    });
  });
});

describe("installCallWindow display sleep blocker", () => {
  function setupBlockerHarness() {
    ipcHandleMap.clear();
    ipcOnMap.clear();
    createdViewContents.length = 0;
    createdWindows.length = 0;

    let nextId = 10;
    const activeIds = new Set<number>();
    const startCalls: string[] = [];
    const stopCalls: number[] = [];
    const blocker = {
      start: vi.fn((type: "prevent-app-suspension" | "prevent-display-sleep") => {
        const id = ++nextId;
        activeIds.add(id);
        startCalls.push(type);
        return id;
      }),
      stop: vi.fn((id: number) => {
        activeIds.delete(id);
        stopCalls.push(id);
      }),
      isStarted: vi.fn((id: number) => activeIds.has(id)),
    };

    const mainFrame = { url: "http://127.0.0.1:41234/chat/private/21" };
    const mainWebContents = { mainFrame, send: vi.fn(), session: {} };
    const mainWindow = { webContents: mainWebContents, isDestroyed: () => false };

    const controller = installCallWindow({
      main: () => mainWindow as never,
      origin: () => "http://127.0.0.1:41234",
      preload: "/tmp/call-preload.cjs",
      powerSaveBlocker: blocker,
    });

    const mainEvent = { sender: mainWebContents, senderFrame: mainFrame };
    const sync = ipcOnMap.get("arkme-call:sync")!;
    const command = ipcOnMap.get("arkme-call:command")!;
    const message = ipcOnMap.get("arkme-call:message")!;
    const release = ipcOnMap.get("arkme-call:release")!;

    return {
      controller,
      blocker,
      activeIds,
      startCalls,
      stopCalls,
      mainEvent,
      sync,
      command,
      message,
      release,
      viewEvent: () => {
        const vc = createdViewContents[createdViewContents.length - 1]!;
        const frame = { id: 1 };
        (vc as unknown as { mainFrame: unknown }).mainFrame = frame;
        return { sender: vc, senderFrame: frame };
      },
    };
  }

  it("blocks display sleep during visible video calls and releases on minimize, hide, hangup, crash, and dispose", () => {
    const h = setupBlockerHarness();

    // Open visible call window and signal shell ready + active video call
    h.sync(h.mainEvent, "call-1", "/call", true, false, false, "");
    h.command(h.mainEvent, "call-1", "call", { mediaType: "video" });
    expect(h.activeIds.size).toBe(0); // Not revealed until shellReady

    h.message(h.viewEvent(), JSON.stringify({ type: "state", hasActiveCall: true, mediaType: "video" }));
    expect(h.startCalls).toEqual(["prevent-display-sleep"]);
    expect(h.activeIds.size).toBe(1);

    // Duplicate state messages do not leak extra blocker IDs
    h.message(h.viewEvent(), JSON.stringify({ type: "begin", mediaType: "video" }));
    expect(h.startCalls).toEqual(["prevent-display-sleep"]);
    expect(h.activeIds.size).toBe(1);

    // Minimizing releases display sleep blocker; restoring re-acquires it
    const win = createdWindows[0]!;
    win.minimized = true;
    win.emit("minimize");
    expect(h.activeIds.size).toBe(0);
    expect(h.stopCalls.length).toBe(1);

    win.minimized = false;
    win.emit("restore");
    expect(h.activeIds.size).toBe(1);

    // Hiding window releases blocker
    h.sync(h.mainEvent, "call-1", "/call", false, false, false, "");
    expect(h.activeIds.size).toBe(0);

    // Showing again re-acquires, then terminal event releases
    h.sync(h.mainEvent, "call-1", "/call", true, false, false, "");
    expect(h.activeIds.size).toBe(1);
    h.message(h.viewEvent(), JSON.stringify({ type: "end" }));
    expect(h.activeIds.size).toBe(0);

    // Re-start video call and verify render-process-gone releases blocker
    h.message(h.viewEvent(), JSON.stringify({ type: "incoming", mediaType: "video" }));
    expect(h.activeIds.size).toBe(1);
    createdViewContents[0]!.listeners.get("render-process-gone")?.();
    expect(h.activeIds.size).toBe(0);

    // Re-start video call and verify dispose releases blocker
    h.message(h.viewEvent(), JSON.stringify({ type: "calling", mediaType: "video" }));
    expect(h.activeIds.size).toBe(1);
    h.controller.dispose();
    expect(h.activeIds.size).toBe(0);
  });

  it("never acquires display sleep blocker for audio-only calls or ambiguous numeric mediaType", () => {
    const h = setupBlockerHarness();
    h.sync(h.mainEvent, "call-audio", "/call", true, false, false, "");
    h.command(h.mainEvent, "call-audio", "call", { mediaType: "audio" });
    h.message(h.viewEvent(), JSON.stringify({ type: "state", hasActiveCall: true, mediaType: "audio" }));
    h.message(h.viewEvent(), JSON.stringify({ type: "begin", mediaType: "audio" }));
    // Ambiguous numeric TUICallKit enum values (e.g. 1=AUDIO) must not be treated as video
    h.message(h.viewEvent(), JSON.stringify({ type: "state", hasActiveCall: true, mediaType: 1 }));
    expect(h.startCalls).toEqual([]);
    expect(h.activeIds.size).toBe(0);
    h.release(h.mainEvent, "call-audio");
  });

  it("resets mediaType after terminal events and releases on hangup, terminate, logout, closed, and loadURL failure", async () => {
    const h = setupBlockerHarness();
    h.sync(h.mainEvent, "call-reset", "/call", true, false, false, "");
    h.command(h.mainEvent, "call-reset", "call", { mediaType: "video" });
    h.message(h.viewEvent(), JSON.stringify({ type: "state", hasActiveCall: true, mediaType: "video" }));
    expect(h.activeIds.size).toBe(1);

    // hangup command immediately releases and clears mediaType so a follow-up call without mediaType stays unblocked
    h.command(h.mainEvent, "call-reset", "hangup", {});
    expect(h.activeIds.size).toBe(0);
    h.command(h.mainEvent, "call-reset", "call", {});
    h.message(h.viewEvent(), JSON.stringify({ type: "begin" }));
    expect(h.activeIds.size).toBe(0);

    // Re-activate video call and test terminate & logout commands
    h.command(h.mainEvent, "call-reset", "call", { video: true });
    expect(h.activeIds.size).toBe(1);
    h.command(h.mainEvent, "call-reset", "terminate", {});
    expect(h.activeIds.size).toBe(0);

    h.command(h.mainEvent, "call-reset", "call", { mediaType: "video" });
    expect(h.activeIds.size).toBe(1);
    h.command(h.mainEvent, "call-reset", "logout", {});
    expect(h.activeIds.size).toBe(0);

    // Window closed event releases blocker
    h.command(h.mainEvent, "call-reset", "call", { mediaType: "video" });
    expect(h.activeIds.size).toBe(1);
    createdWindows[0]!.emit("closed");
    expect(h.activeIds.size).toBe(0);

    // loadURL failure releases blocker on new session
    h.sync(h.mainEvent, "call-fail", "/call", true, false, false, "");
    const vc = createdViewContents[createdViewContents.length - 1]!;
    vc.loadURL.mockRejectedValueOnce(new Error("load failed"));
    h.command(h.mainEvent, "call-fail", "call", { mediaType: "video" });
    h.message(h.viewEvent(), JSON.stringify({ type: "state", hasActiveCall: true, mediaType: "video" }));
    expect(h.activeIds.size).toBe(1);
    h.message(h.viewEvent(), JSON.stringify({ type: "fatal_error" }));
    expect(h.activeIds.size).toBe(0);
    h.controller.dispose();
  });
});
