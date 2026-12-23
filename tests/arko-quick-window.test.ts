import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  ARKO_QUICK_WINDOW_DEFAULT_HEIGHT,
  ARKO_QUICK_WINDOW_DEFAULT_WIDTH,
  authorizeArkoFloatAction,
  clampArkoQuickWindowPosition,
  decodeValidatedPngBase64,
  isTrustedArkoFloatSender,
  normalizeArkoShortcutAccelerator,
  parseSavedQuickWindowPositions,
  QuickWindowPositionTracker,
  resolveArkoQuickWindowBackgroundColor,
  resolveArkoQuickWindowChromeOptions,
  resolveArkoQuickWindowPosition,
  resolveAuthorizedCaptureTarget,
  updateSavedQuickWindowPositions,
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

  it("uses pure frameless chrome without conflicting hiddenInset and follows dark/light theme background", () => {
    expect(resolveArkoQuickWindowChromeOptions("darwin")).toEqual({ frame: false });
    expect(resolveArkoQuickWindowChromeOptions("win32")).toEqual({ frame: false });
    expect(resolveArkoQuickWindowChromeOptions("linux")).toEqual({ frame: false });
    expect("titleBarStyle" in resolveArkoQuickWindowChromeOptions("darwin")).toBe(false);

    expect(resolveArkoQuickWindowBackgroundColor(false)).toBe("#ffffff");
    expect(resolveArkoQuickWindowBackgroundColor(true)).toBe("#17191d");
  });

  it("restores saved per-display position, clamps out-of-bounds DIP coords, and avoids -0", () => {
    const workArea = { x: 0, y: 25, width: 1440, height: 875 };
    const windowSize = { width: 460, height: 640 };

    // Default centered-upper placement when no saved position exists
    expect(resolveArkoQuickWindowPosition({ workArea, windowSize })).toEqual({
      x: 490,
      y: 91,
    });

    // Restores valid saved position verbatim
    expect(
      resolveArkoQuickWindowPosition({
        workArea,
        windowSize,
        savedPosition: { x: 920, y: 180 },
      }),
    ).toEqual({ x: 920, y: 180 });

    // Clamps off-screen position after display shrink/unplug
    expect(
      resolveArkoQuickWindowPosition({
        workArea,
        windowSize,
        savedPosition: { x: 2400, y: -200 },
      }),
    ).toEqual({ x: 980, y: 25 });

    // Eliminates -0 on negative fractional secondary displays
    const negWorkArea = { x: -1920, y: 0, width: 1920, height: 1080 };
    const negClamped = clampArkoQuickWindowPosition({ x: -0.4, y: -0.4 }, { x: 0, y: 0, width: 1000, height: 800 }, windowSize);
    expect(Object.is(negClamped.x, -0)).toBe(false);
    expect(Object.is(negClamped.y, -0)).toBe(false);
    expect(resolveArkoQuickWindowPosition({ workArea: negWorkArea, windowSize, savedPosition: { x: -500, y: 120 } })).toEqual({
      x: -500,
      y: 120,
    });
  });

  it("parses and bounds saved quick-window display positions safely in strict recency order even for numeric display IDs", () => {
    expect(parseSavedQuickWindowPositions(null)).toEqual({});
    expect(parseSavedQuickWindowPositions([])).toEqual({});
    expect(
      parseSavedQuickWindowPositions({
        "101": { x: 100.6, y: 200.2 },
        bad: { x: Number.NaN, y: 10 },
        huge: { x: 999_999, y: 0 },
        str: "invalid",
      }),
    ).toEqual({ "d:101": { x: 101, y: 200 } });

    // Numeric Electron display IDs ("1".."16") must preserve LRU recency order rather than numeric ascending order
    let state: Record<string, { x: number; y: number }> = {};
    for (let i = 1; i <= 16; i += 1) {
      state = updateSavedQuickWindowPositions(state, String(i), { x: i * 10, y: i * 5 });
    }
    // Re-touch smallest numeric ID "1" so "2" becomes the oldest
    state = updateSavedQuickWindowPositions(state, "1", { x: 999, y: 888 });
    // Persist & reload round-trip before adding 17th display
    const reloaded = parseSavedQuickWindowPositions(JSON.parse(JSON.stringify(state)));
    const afterEvict = updateSavedQuickWindowPositions(reloaded, "17", { x: 170, y: 85 });
    expect(Object.keys(afterEvict)).toHaveLength(16);
    expect(afterEvict["d:1"]).toEqual({ x: 999, y: 888 });
    expect(afterEvict["d:2"]).toBeUndefined();
    expect(afterEvict["d:17"]).toEqual({ x: 170, y: 85 });
  });

  it("handles cross-display macOS drags without overwriting origin display, flushes before hide on Linux, and ignores OS relocation after display unplug", () => {
    vi.useFakeTimers();
    try {
      const displayA = { x: 0, y: 25, width: 1440, height: 875 };
      const displayB = { x: 1440, y: 0, width: 1920, height: 1080 };

      // 1. macOS: continuous drag from Display A -> Display B (moved aliases move in Electron 43.2.0)
      let macNow = 1000;
      const macCommits: Array<Record<string, { x: number; y: number }>> = [];
      const macTracker = new QuickWindowPositionTracker({
        platform: "darwin",
        initialPositions: { A: { x: 200, y: 120 } },
        onCommit: (next) => macCommits.push(next),
        now: () => macNow,
        settleDelayMs: 220,
      });

      macTracker.onWillMove();
      // Intermediate moves near right edge of A (with moved firing alongside move on macOS)
      macNow += 30;
      macTracker.onMove({ bounds: { x: 1300, y: 150, width: 460, height: 640 }, displayKey: "A", workArea: displayA, visible: true });
      macTracker.onMoved({ bounds: { x: 1300, y: 150, width: 460, height: 640 }, displayKey: "A", workArea: displayA, visible: true });
      macNow += 30;
      // Crossed onto Display B and released
      macTracker.onMove({ bounds: { x: 1700, y: 210, width: 460, height: 640 }, displayKey: "B", workArea: displayB, visible: true });
      macTracker.onMoved({ bounds: { x: 1700, y: 210, width: 460, height: 640 }, displayKey: "B", workArea: displayB, visible: true });

      // Nothing committed yet mid-drag
      expect(macCommits).toHaveLength(0);
      vi.advanceTimersByTime(220);
      expect(macCommits).toHaveLength(1);
      // Display A keeps its original saved position (200, 120); Display B gets final spot (1700, 210)
      expect(macTracker.getSavedPosition("A")).toEqual({ x: 200, y: 120 });
      expect(macTracker.getSavedPosition("B")).toEqual({ x: 1700, y: 210 });

      // 1b. macOS: single drag pausing >1700ms at Display A edge before continuing onto Display B (no new will-move)
      //     still rolls back Display A to its pre-drag position and saves Display B.
      let macPauseNow = 2000;
      const macPauseTracker = new QuickWindowPositionTracker({
        platform: "darwin",
        initialPositions: { "1": { x: 200, y: 120 } },
        onCommit: () => undefined,
        now: () => macPauseNow,
        settleDelayMs: 220,
      });
      macPauseTracker.onWillMove();
      macPauseNow += 20;
      macPauseTracker.onMove({ bounds: { x: 1300, y: 150, width: 460, height: 640 }, displayKey: "1", workArea: displayA, visible: true });
      // Pause 1700ms (> old 1500ms window!) mid-drag on A edge without releasing
      macPauseNow += 1700;
      vi.advanceTimersByTime(1700);
      // Continue same drag across onto Display B
      macPauseTracker.onMove({ bounds: { x: 1700, y: 150, width: 460, height: 640 }, displayKey: "2", workArea: displayB, visible: true });
      macPauseNow += 250;
      vi.advanceTimersByTime(250);
      expect(macPauseTracker.getSavedPosition("1")).toEqual({ x: 200, y: 120 });
      expect(macPauseTracker.getSavedPosition("2")).toEqual({ x: 1700, y: 150 });

      // 1c. macOS: two independent drags separated by only 600ms (each starts with onWillMove) MUST preserve Drag 1's position on A
      let macTwoDragNow = 4000;
      const macTwoDrag = new QuickWindowPositionTracker({
        platform: "darwin",
        initialPositions: { "1": { x: 100, y: 100 } },
        onCommit: () => undefined,
        now: () => macTwoDragNow,
        settleDelayMs: 220,
      });
      // Drag 1: move on Display 1 to (700, 120) and settle
      macTwoDrag.onWillMove();
      macTwoDrag.onMove({ bounds: { x: 700, y: 120, width: 460, height: 640 }, displayKey: "1", workArea: displayA, visible: true });
      macTwoDragNow += 250;
      vi.advanceTimersByTime(250);
      expect(macTwoDrag.getSavedPosition("1")).toEqual({ x: 700, y: 120 });
      // 600ms later, start independent Drag 2 onto Display 2 -> must NOT roll back Display 1 to (100, 100)
      macTwoDragNow += 600;
      macTwoDrag.onWillMove();
      macTwoDrag.onMove({ bounds: { x: 1750, y: 180, width: 460, height: 640 }, displayKey: "2", workArea: displayB, visible: true });
      macTwoDragNow += 250;
      vi.advanceTimersByTime(250);
      expect(macTwoDrag.getSavedPosition("1")).toEqual({ x: 700, y: 120 });
      expect(macTwoDrag.getSavedPosition("2")).toEqual({ x: 1750, y: 180 });

      // 2. Display unplug triggers OS auto-relocation to Display A without will-move -> must NOT overwrite A,
      //    while an intentional user drag (with will-move) within 500ms after display change IS recorded.
      macNow += 1000;
      macTracker.onDisplayChange();
      macNow += 50;
      macTracker.onMove({ bounds: { x: 800, y: 100, width: 460, height: 640 }, displayKey: "A", workArea: displayA, visible: true });
      vi.advanceTimersByTime(500);
      expect(macTracker.getSavedPosition("A")).toEqual({ x: 200, y: 120 });

      macTracker.onDisplayChange();
      macNow += 60;
      macTracker.onWillMove();
      macTracker.onMove({ bounds: { x: 310, y: 140, width: 460, height: 640 }, displayKey: "A", workArea: displayA, visible: true });
      vi.advanceTimersByTime(250);
      expect(macTracker.getSavedPosition("A")).toEqual({ x: 310, y: 140 });

      // 3. Linux: drag followed immediately (<160ms) by hide/dispose flushes candidate before hiding
      let linuxNow = 5000;
      const linuxCommits: Array<Record<string, { x: number; y: number }>> = [];
      const linuxTracker = new QuickWindowPositionTracker({
        platform: "linux",
        initialPositions: {},
        onCommit: (next) => linuxCommits.push(next),
        now: () => linuxNow,
        settleDelayMs: 220,
      });
      linuxTracker.markProgrammaticPosition({ x: 490, y: 91 });
      linuxNow += 50;
      // Programmatic echo within guard window is ignored
      linuxTracker.onMove({ bounds: { x: 490, y: 91, width: 460, height: 640 }, displayKey: "A", workArea: displayA, visible: true });
      expect(linuxTracker.flushPending()).toBe(false);

      // User drags to (620, 180) and immediately presses Esc 40ms later
      linuxNow += 400;
      linuxTracker.onMove({ bounds: { x: 620, y: 180, width: 460, height: 640 }, displayKey: "A", workArea: displayA, visible: true });
      linuxNow += 40;
      expect(linuxTracker.flushPending()).toBe(true);
      expect(linuxTracker.getSavedPosition("A")).toEqual({ x: 620, y: 180 });
      expect(linuxCommits).toHaveLength(1);

      // Linux display unplug suppression ignores OS relocation move
      linuxNow += 1000;
      linuxTracker.onDisplayChange();
      linuxNow += 100;
      linuxTracker.onMove({ bounds: { x: 100, y: 100, width: 460, height: 640 }, displayKey: "A", workArea: displayA, visible: true });
      vi.advanceTimersByTime(300);
      expect(linuxTracker.getSavedPosition("A")).toEqual({ x: 620, y: 180 });

      // 4. Windows: repeated will-move + move (WM_MOVING) across Display A -> B followed by single moved (WM_EXITSIZEMOVE)
      //    must NOT overwrite Display A with intermediate coordinates and commits ONLY on release (even right after display change).
      const winCommits: Array<Record<string, { x: number; y: number }>> = [];
      let winNow = 8000;
      const winTracker = new QuickWindowPositionTracker({
        platform: "win32",
        initialPositions: { "1": { x: 200, y: 120 } },
        onCommit: (next) => winCommits.push(next),
        now: () => winNow,
      });
      winTracker.onDisplayChange();
      winNow += 80;
      winTracker.onWillMove();
      winTracker.onMove({ bounds: { x: 900, y: 80, width: 460, height: 640 }, displayKey: "1", workArea: displayA, visible: true });
      // Repeated WM_MOVING will-move mid-drag before crossing onto Display 2
      winTracker.onWillMove();
      winTracker.onMove({ bounds: { x: 1300, y: 150, width: 460, height: 640 }, displayKey: "1", workArea: displayA, visible: true });
      winTracker.onWillMove();
      winTracker.onMove({ bounds: { x: 1700, y: 150, width: 460, height: 640 }, displayKey: "2", workArea: displayB, visible: true });
      vi.advanceTimersByTime(500);
      expect(winCommits).toHaveLength(0);
      winTracker.onMoved({ bounds: { x: 1700, y: 150, width: 460, height: 640 }, displayKey: "2", workArea: displayB, visible: true });
      expect(winCommits).toHaveLength(1);
      expect(winTracker.getSavedPosition("1")).toEqual({ x: 200, y: 120 });
      expect(winTracker.getSavedPosition("2")).toEqual({ x: 1700, y: 150 });

      // 5. Same-coordinate re-touch via QuickWindowPositionTracker still updates LRU recency order and commits
      const initialSixteen: Record<string, { x: number; y: number }> = {};
      for (let i = 1; i <= 16; i += 1) {
        initialSixteen[String(i)] = { x: i * 10, y: 100 };
      }
      const lruCommits: Array<Record<string, { x: number; y: number }>> = [];
      const lruTracker = new QuickWindowPositionTracker({
        platform: "win32",
        initialPositions: initialSixteen,
        onCommit: (next) => lruCommits.push(next),
      });
      // Re-touch oldest display "1" at its exact same coordinates (10, 100)
      lruTracker.onWillMove();
      lruTracker.onMoved({ bounds: { x: 10, y: 100, width: 460, height: 640 }, displayKey: "1", workArea: displayA, visible: true });
      expect(lruCommits).toHaveLength(1);
      // Persist/reload round-trip then add 17th display -> "2" evicted, "1" preserved
      const reloadedLru = new QuickWindowPositionTracker({
        platform: "win32",
        initialPositions: parseSavedQuickWindowPositions(JSON.parse(JSON.stringify(lruCommits[0]))),
        onCommit: () => undefined,
      });
      reloadedLru.onWillMove();
      reloadedLru.onMoved({ bounds: { x: 300, y: 120, width: 460, height: 640 }, displayKey: "17", workArea: displayA, visible: true });
      expect(reloadedLru.getSavedPosition("1")).toEqual({ x: 10, y: 100 });
      expect(reloadedLru.getSavedPosition("2")).toBeNull();
      expect(reloadedLru.getSavedPosition("17")).toEqual({ x: 300, y: 120 });
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform !== "darwin")(
    "verifies frameless quick-window 100% full-height layout, drag hit regions, and macOS safe-floating modal allowlist in real Electron",
    async () => {
      const { installMacWindowDragRegion } = await import("../src/mac-window-drag.js");
      let dragScript = "";
      await installMacWindowDragRegion("darwin", {
        isDestroyed: () => false,
        webContents: {
          executeJavaScript: async (value) => {
            dragScript = value;
          },
        },
      });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ARKME_TEST_DRAG_SCRIPT: dragScript,
        ARKME_TEST_QUICK_CHROME: JSON.stringify(resolveArkoQuickWindowChromeOptions(process.platform)),
        ARKME_TEST_QUICK_BG_DARK: resolveArkoQuickWindowBackgroundColor(true),
        ARKME_TEST_QUICK_WIDTH: String(ARKO_QUICK_WINDOW_DEFAULT_WIDTH),
        ARKME_TEST_QUICK_HEIGHT: String(ARKO_QUICK_WINDOW_DEFAULT_HEIGHT),
      };
      delete env.ELECTRON_RUN_AS_NODE;
      const electron = createRequire(import.meta.url)("electron") as string;
      const { stdout } = await promisify(execFile)(
        electron,
        [fileURLToPath(new URL("./fixtures/arko-quick-window-electron.cjs", import.meta.url))],
        { env, timeout: 25_000 },
      );
      expect(stdout).toContain("arko-quick-window-electron passed");
    },
    30_000,
  );
});
