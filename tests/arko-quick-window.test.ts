import { describe, expect, it } from "vitest";
import {
  authorizeArkoFloatAction,
  decodeValidatedPngBase64,
  isTrustedArkoFloatSender,
  normalizeArkoShortcutAccelerator,
  resolveAuthorizedCaptureTarget,
} from "../src/arko-quick-window.js";

describe("arko-quick-window security & validation helpers", () => {
  it("normalizes and validates shortcut accelerators requiring primary modifier & blocking reserved OS combos", () => {
    expect(normalizeArkoShortcutAccelerator("Option+Space")).toBe("Option+Space");
    expect(normalizeArkoShortcutAccelerator("  Alt+Shift+A  ")).toBe("Alt+Shift+A");
    expect(normalizeArkoShortcutAccelerator("CommandOrControl+Shift+A")).toBe("CommandOrControl+Shift+A");
    // Reject single key or Shift-only shortcuts (prevents global typing hijack)
    expect(normalizeArkoShortcutAccelerator("Space")).toBeNull();
    expect(normalizeArkoShortcutAccelerator("Shift+A")).toBeNull();
    expect(normalizeArkoShortcutAccelerator("Shift+Space")).toBeNull();
    // Reject reserved single-modifier OS shortcuts
    expect(normalizeArkoShortcutAccelerator("CommandOrControl+C")).toBeNull();
    expect(normalizeArkoShortcutAccelerator("Command+Q")).toBeNull();
    expect(normalizeArkoShortcutAccelerator("")).toBeNull();
    expect(normalizeArkoShortcutAccelerator("Option+Space\nEvil")).toBeNull();
  });

  it("validates PNG magic header and rejects invalid/oversized base64", () => {
    const validPng =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const decoded = decodeValidatedPngBase64(`data:image/png;base64,${validPng}`);
    expect(decoded).not.toBeNull();
    expect(decoded![0]).toBe(0x89);
    expect(decoded![1]).toBe(0x50);

    expect(decodeValidatedPngBase64(Buffer.from("not-a-png").toString("base64"))).toBeNull();
    expect(decodeValidatedPngBase64("")).toBeNull();
  });

  it("enforces main-frame origin and allowed window ID for IPC senders", () => {
    expect(
      isTrustedArkoFloatSender(
        "http://127.0.0.1:43210/?arkmeQuickArko=1",
        true,
        "http://127.0.0.1:43210",
        7,
        (id) => id === 7,
      ),
    ).toBe(true);

    // Reject iframe/subframe senders (sandboxed miniapp iframe must never call capturePage directly)
    expect(
      isTrustedArkoFloatSender(
        "http://127.0.0.1:43210/miniapp-preview/foo",
        false,
        "http://127.0.0.1:43210",
        7,
        () => true,
      ),
    ).toBe(false);

    expect(
      isTrustedArkoFloatSender(
        "https://evil.example.com",
        true,
        "http://127.0.0.1:43210",
        7,
        () => true,
      ),
    ).toBe(false);
  });

  it("enforces privacy_locked across capture-page, copy-image, save-image, and shortcut-set", () => {
    expect(authorizeArkoFloatAction({ trusted: false, blocked: false })).toMatchObject({
      ok: false,
      code: "untrusted_sender",
    });
    expect(authorizeArkoFloatAction({ trusted: true, blocked: true })).toMatchObject({
      ok: false,
      code: "privacy_locked",
    });
    expect(authorizeArkoFloatAction({ trusted: true, blocked: false })).toEqual({ ok: true });
  });

  it("strictly restricts Quick Window capture target to allowlisted same-origin windows (never arbitrary BrowserWindow)", () => {
    const origin = "http://127.0.0.1:43210";
    const mainWin = { id: 1, url: `${origin}/`, destroyed: false };
    const convWin = { id: 2, url: `${origin}/?arkmeConversation=1`, destroyed: false };
    const quickWin = { id: 3, url: `${origin}/?arkmeQuickArko=1`, destroyed: false };
    const unallowedWin = { id: 4, url: `${origin}/?arkmeLongArticle=1`, destroyed: false };
    const foreignWin = { id: 5, url: "https://external.example.com/", destroyed: false };
    const allowedIds = new Set([1, 2]);

    // Quick window with allowlisted lastSourceWindowId captures convWin
    expect(
      resolveAuthorizedCaptureTarget({
        senderWindow: quickWin,
        quickWindowId: 3,
        lastSourceWindowId: 2,
        mainWindow: mainWin,
        candidates: [mainWin, convWin, quickWin, unallowedWin, foreignWin],
        expectedOrigin: origin,
        isAllowedWindow: (id) => allowedIds.has(id),
      })?.id,
    ).toBe(2);

    // Quick window with non-allowlisted lastSourceWindowId falls back to mainWin (never unallowedWin)
    expect(
      resolveAuthorizedCaptureTarget({
        senderWindow: quickWin,
        quickWindowId: 3,
        lastSourceWindowId: 4,
        mainWindow: mainWin,
        candidates: [mainWin, quickWin, unallowedWin, foreignWin],
        expectedOrigin: origin,
        isAllowedWindow: (id) => allowedIds.has(id),
      })?.id,
    ).toBe(1);

    // When mainWin is unavailable, NEVER fall back to unallowedWin or foreignWin
    expect(
      resolveAuthorizedCaptureTarget({
        senderWindow: quickWin,
        quickWindowId: 3,
        lastSourceWindowId: 4,
        mainWindow: null,
        candidates: [quickWin, unallowedWin, foreignWin],
        expectedOrigin: origin,
        isAllowedWindow: (id) => allowedIds.has(id),
      }),
    ).toBeNull();
  });
});
