import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ipcListeners = new Map<string, Set<(...args: unknown[]) => void>>();
const screenArea = { x: 0, y: 25, width: 1440, height: 875 };

vi.mock("electron", () => ({
  BrowserWindow: class {},
  ipcMain: {
    on(channel: string, listener: (...args: unknown[]) => void) {
      if (!ipcListeners.has(channel)) ipcListeners.set(channel, new Set());
      ipcListeners.get(channel)!.add(listener);
    },
    removeListener(channel: string, listener: (...args: unknown[]) => void) {
      ipcListeners.get(channel)?.delete(listener);
    },
  },
  screen: {
    getDisplayMatching: () => ({ workArea: screenArea }),
  },
}));

vi.mock("../src/external-browser.js", () => ({
  openExternalBrowser: vi.fn(),
}));

import { installAttachmentPreviewNative } from "../src/attachment-preview-native.js";

class FakeWebContents extends EventEmitter {
  mainFrame = { id: 1 };
  private url: string;
  constructor(url = "http://127.0.0.1:3000/chat") {
    super();
    this.url = url;
  }
  getURL() { return this.url; }
  setWindowOpenHandler = vi.fn();
}

class FakeBrowserWindow extends EventEmitter {
  webContents: FakeWebContents;
  private destroyed = false;
  private minimized = false;
  private maximized = false;
  private fullscreen = false;
  private bounds: { x: number; y: number; width: number; height: number };
  minWidth = 0;
  minHeight = 0;
  backgroundColor = "#ffffff";
  show = vi.fn(() => {});
  focus = vi.fn(() => {});
  restore = vi.fn(() => { this.minimized = false; });
  setMenu = vi.fn();
  destroy = vi.fn(() => { this.destroyed = true; this.emit("closed"); });
  setBackgroundColor = vi.fn((color: string) => { this.backgroundColor = color; });

  constructor(bounds = { x: 100, y: 80, width: 800, height: 600 }, url?: string) {
    super();
    this.bounds = { ...bounds };
    this.webContents = new FakeWebContents(url);
  }
  isDestroyed() { return this.destroyed; }
  isMinimized() { return this.minimized; }
  isMaximized() { return this.maximized; }
  isFullScreen() { return this.fullscreen; }
  setMinimized(value: boolean) { this.minimized = value; }
  setMaximized(value: boolean) {
    this.maximized = value;
    this.emit(value ? "maximize" : "unmaximize");
  }
  getBounds() { return { ...this.bounds }; }
  getNormalBounds() { return { ...this.bounds }; }
  getContentBounds() { return { ...this.bounds, height: Math.max(0, this.bounds.height - 28) }; }
  setMinimumSize(w: number, h: number) {
    this.minWidth = w;
    this.minHeight = h;
    // Simulate Windows/Linux immediate min-size clamping resize emission
    if (this.bounds.width < w || this.bounds.height < h) {
      this.bounds = { ...this.bounds, width: Math.max(this.bounds.width, w), height: Math.max(this.bounds.height, h) };
      this.emit("resize");
    }
  }
  setBounds(next: { x: number; y: number; width: number; height: number }) {
    this.bounds = { ...next };
    this.emit("resize");
    this.emit("move");
  }
  simulateUserResize(width: number, height: number) {
    this.emit("will-resize");
    this.bounds = { ...this.bounds, width, height };
    this.emit("resize");
  }
}

function sendIpc(sender: FakeWebContents, action: unknown, payload?: unknown, frame?: unknown) {
  const event = { sender, senderFrame: frame ?? sender.mainFrame };
  for (const listener of ipcListeners.get("arkme-attachment-preview") ?? []) {
    listener(event, action, payload);
  }
}

describe("installAttachmentPreviewNative state machine", () => {
  beforeEach(() => {
    ipcListeners.clear();
  });

  it("preserves remembered document bounds when switching from a narrow image without min-size clamp pollution", () => {
    const main = new FakeBrowserWindow({ x: 100, y: 80, width: 1100, height: 800 });
    const manager = installAttachmentPreviewNative(main as never, () => "http://127.0.0.1:3000");

    // 1. Open document and user-resize to 700x500
    const docResp = manager.handle({ url: "about:blank", frameName: "arkme-attachment-preview", features: "width=800,height=600,arkmeKind=document" });
    expect(docResp?.action).toBe("allow");
    const child = new FakeBrowserWindow((docResp as { overrideBrowserWindowOptions: { x: number; y: number; width: number; height: number } }).overrideBrowserWindowOptions);
    main.webContents.emit("did-create-window", child, { url: "about:blank", frameName: "arkme-attachment-preview" });
    child.simulateUserResize(700, 500);
    expect(child.getNormalBounds().width).toBe(700);

    // 2. Switch to narrow portrait image (320x700)
    sendIpc(main.webContents, "fit", { contentWidth: 320, contentHeight: 672, kind: "image", generation: 1 });
    expect(child.minWidth).toBe(320);
    expect(child.getNormalBounds().width).toBe(320);

    // 3. Switch back to document: must restore 700x500 without min-size clamp polluting document bucket
    sendIpc(main.webContents, "fit", { contentWidth: 800, contentHeight: 600, kind: "document", generation: 2 });
    expect(child.minWidth).toBe(560);
    expect(child.getNormalBounds().width).toBe(700);
    expect(child.getNormalBounds().height).toBe(500);

    // 4. Close and reopen document: still 700x500
    child.emit("close");
    child.destroy();
    const reopen = manager.handle({ url: "about:blank", frameName: "arkme-attachment-preview", features: "width=800,height=600,arkmeKind=document" });
    expect((reopen as { overrideBrowserWindowOptions: { width: number; height: number } }).overrideBrowserWindowOptions.width).toBe(700);
    expect((reopen as { overrideBrowserWindowOptions: { width: number; height: number } }).overrideBrowserWindowOptions.height).toBe(500);
  });

  it("rejects stale fit generations, locks fit after user resize unless forced, and ignores maximize transitions", () => {
    const main = new FakeBrowserWindow({ x: 100, y: 80, width: 1100, height: 800 });
    const manager = installAttachmentPreviewNative(main as never, () => "http://127.0.0.1:3000");
    const resp = manager.handle({ url: "about:blank", frameName: "arkme-attachment-preview", features: "width=340,height=700,arkmeKind=image" });
    const child = new FakeBrowserWindow((resp as { overrideBrowserWindowOptions: { x: number; y: number; width: number; height: number } }).overrideBrowserWindowOptions);
    main.webContents.emit("did-create-window", child, { url: "about:blank", frameName: "arkme-attachment-preview" });

    // Maximize -> unmaximize must NOT lock auto-fit
    child.setMaximized(true);
    child.emit("resize");
    child.setMaximized(false);
    child.emit("resize");

    sendIpc(main.webContents, "fit", { contentWidth: 900, contentHeight: 480, kind: "image", generation: 5 });
    expect(child.getNormalBounds().width).toBe(900);

    // Stale generation < 5 is rejected
    sendIpc(main.webContents, "fit", { contentWidth: 340, contentHeight: 680, kind: "image", generation: 4 });
    expect(child.getNormalBounds().width).toBe(900);

    // User manual resize locks auto-fit for current image session
    child.simulateUserResize(620, 520);
    sendIpc(main.webContents, "fit", { contentWidth: 340, contentHeight: 680, kind: "image", generation: 6 });
    expect(child.getNormalBounds().width).toBe(620);

    // Explicit force bypasses user lock
    sendIpc(main.webContents, "fit", { contentWidth: 340, contentHeight: 680, kind: "image", generation: 7, force: true });
    expect(child.getNormalBounds().width).toBe(340);
  });

  it("reveals minimized opener on reveal-opener and rejects spoofed senders or non-main frames", () => {
    const main = new FakeBrowserWindow({ x: 100, y: 80, width: 1100, height: 800 });
    const spoof = new FakeWebContents("http://127.0.0.1:3000/chat");
    installAttachmentPreviewNative(main as never, () => "http://127.0.0.1:3000");

    main.setMinimized(true);
    sendIpc(spoof, "reveal-opener");
    expect(main.isMinimized()).toBe(true);
    expect(main.show).not.toHaveBeenCalled();

    sendIpc(main.webContents, "reveal-opener", undefined, { id: 999 });
    expect(main.isMinimized()).toBe(true);

    sendIpc(main.webContents, "reveal-opener");
    expect(main.isMinimized()).toBe(false);
    expect(main.restore).toHaveBeenCalledTimes(1);
    expect(main.show).toHaveBeenCalledTimes(1);
    expect(main.focus).toHaveBeenCalledTimes(1);
  });
});
