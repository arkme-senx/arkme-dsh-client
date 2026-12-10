import { describe, expect, it } from "vitest";
import {
  captureWindowLongScreenshot,
  clampDipRect,
  computeSliceCopyWindow,
  computeStitchedOutputDimensions,
  encodeStitchedPngWithBudget,
  isTrustedLongCaptureFrameUrl,
  matchSubframeBySrc,
  probeWindowLongCapture,
  stitchBgraSlices,
  type CaptureImageAdapter,
  type FrameAdapter,
  type WindowAdapter,
} from "../src/arko-long-screenshot.js";

function solidBgra(width: number, height: number, b: number, g: number, r: number, a = 255): Buffer {
  const buf = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const off = i * 4;
    buf[off] = b;
    buf[off + 1] = g;
    buf[off + 2] = r;
    buf[off + 3] = a;
  }
  return buf;
}

function makeMockCaptureImage(width: number, height: number, bgra: Buffer): CaptureImageAdapter {
  return {
    getSize: () => ({ width, height }),
    toBitmap: () => bgra,
    toPNG: () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    resize: ({ width: nw, height: nh }) =>
      makeMockCaptureImage(nw, nh, solidBgra(nw, nh, bgra[0] ?? 0, bgra[1] ?? 0, bgra[2] ?? 0, 255)),
  };
}

describe("arko-long-screenshot pure geometry, security, and stitching helpers", () => {
  it("restricts frame inspection strictly to expectedOrigin or loopback /miniapp-preview/ frames", () => {
    const origin = "http://127.0.0.1:43210";
    expect(isTrustedLongCaptureFrameUrl(`${origin}/?arkmeMiniApp=1`, origin)).toBe(true);
    expect(isTrustedLongCaptureFrameUrl("http://127.0.0.1:51234/miniapp-preview/ext_1?r=1", origin)).toBe(true);
    expect(isTrustedLongCaptureFrameUrl("http://localhost:51234/miniapp-preview/ext_1", origin)).toBe(true);

    expect(isTrustedLongCaptureFrameUrl("http://127.0.0.1:51234/other", origin)).toBe(false);
    expect(isTrustedLongCaptureFrameUrl("https://evil.example.com/miniapp-preview/x", origin)).toBe(false);
    expect(isTrustedLongCaptureFrameUrl("file:///etc/passwd", origin)).toBe(false);
    expect(isTrustedLongCaptureFrameUrl("about:blank", origin)).toBe(false);
    expect(isTrustedLongCaptureFrameUrl("", origin)).toBe(false);
  });

  it("refuses ambiguous same-origin subframe fallback when multiple subframes share origin (F6)", () => {
    const origin = "http://127.0.0.1:43210";
    const f1 = { url: "http://127.0.0.1:55000/miniapp-preview/app1/pageA" };
    const f2 = { url: "http://127.0.0.1:55000/miniapp-preview/app2/pageB" };
    expect(matchSubframeBySrc([f1], "http://127.0.0.1:55000/miniapp-preview/app1/init", origin)).toBe(f1);
    expect(matchSubframeBySrc([f1, f2], "http://127.0.0.1:55000/miniapp-preview/other", origin)).toBeNull();
  });

  it("clamps DIP capture rects to viewport bounds and rejects tiny boxes", () => {
    expect(clampDipRect({ x: -10, y: 20, width: 500, height: 400 }, { width: 800, height: 600 })).toEqual({
      x: 0,
      y: 20,
      width: 500,
      height: 400,
    });
    expect(clampDipRect({ x: 700, y: 500, width: 300, height: 300 }, { width: 800, height: 600 })).toBeNull();
    expect(clampDipRect({ x: 100, y: 100, width: 900, height: 700 }, { width: 800, height: 600 })).toEqual({
      x: 100,
      y: 100,
      width: 700,
      height: 500,
    });
  });

  it("computes overlap-free slice windows including fractional 1.5x DPR without cumulative seam drift (F3)", () => {
    const w0 = computeSliceCopyWindow({
      actualScrollTopCss: 0,
      viewportCssHeight: 700,
      capturedEndCss: 0,
      maxCaptureCssHeight: 1600,
      slicePxHeight: 1400,
    });
    expect(w0).toEqual({
      skipCss: 0,
      copyCss: 700,
      srcStartRow: 0,
      copyRows: 1400,
      nextCapturedEndCss: 700,
    });

    const w2 = computeSliceCopyWindow({
      actualScrollTopCss: 900,
      viewportCssHeight: 700,
      capturedEndCss: 1400,
      maxCaptureCssHeight: 1600,
      slicePxHeight: 1400,
    });
    expect(w2).toEqual({
      skipCss: 500,
      copyCss: 200,
      srcStartRow: 1000,
      copyRows: 400,
      nextCapturedEndCss: 1600,
    });

    // Fractional 1.5x DPR: 101 CSS px viewport -> 152px slice; two consecutive slices sum to exact Math.round(202 * (152/101))
    const f0 = computeSliceCopyWindow({
      actualScrollTopCss: 0,
      viewportCssHeight: 101,
      capturedEndCss: 0,
      maxCaptureCssHeight: 202,
      slicePxHeight: 152,
    });
    const f1 = computeSliceCopyWindow({
      actualScrollTopCss: 101,
      viewportCssHeight: 101,
      capturedEndCss: 101,
      maxCaptureCssHeight: 202,
      slicePxHeight: 152,
    });
    expect(f0!.copyRows + f1!.copyRows).toBe(Math.round(202 * (152 / 101)));

    // Refuses to silently bridge an uncaptured forward gap
    expect(
      computeSliceCopyWindow({
        actualScrollTopCss: 200,
        viewportCssHeight: 300,
        capturedEndCss: 0,
        maxCaptureCssHeight: 900,
        slicePxHeight: 300,
      }),
    ).toBeNull();
  });

  it("enforces 12000px height cap and 36M pixel area budget", () => {
    expect(computeStitchedOutputDimensions({ nativePxWidth: 1600, nativePxHeight: 8000 })).toEqual({
      width: 1600,
      height: 8000,
      scale: 1,
      constrainedByBudget: false,
    });

    const overHeight = computeStitchedOutputDimensions({ nativePxWidth: 2000, nativePxHeight: 15000 });
    expect(overHeight.height).toBe(12000);
    expect(overHeight.constrainedByBudget).toBe(true);

    const overArea = computeStitchedOutputDimensions({ nativePxWidth: 4000, nativePxHeight: 11000 });
    expect(overArea.width * overArea.height).toBeLessThanOrEqual(36_000_000);
    expect(overArea.constrainedByBudget).toBe(true);
  });

  it("stitches Retina BGRA slices seamlessly without duplicating overlapping tail rows", () => {
    const s0 = solidBgra(4, 200, 0, 0, 255);
    const s1 = solidBgra(4, 200, 0, 255, 0);
    const s2 = solidBgra(4, 200, 0, 255, 0);
    solidBgra(4, 100, 255, 0, 0).copy(s2, 4 * 100 * 4);

    const stitched = stitchBgraSlices({
      maxCaptureCssHeight: 250,
      slices: [
        { actualScrollTopCss: 0, viewportCssHeight: 100, pxWidth: 4, pxHeight: 200, bitmap: s0 },
        { actualScrollTopCss: 100, viewportCssHeight: 100, pxWidth: 4, pxHeight: 200, bitmap: s1 },
        { actualScrollTopCss: 150, viewportCssHeight: 100, pxWidth: 4, pxHeight: 200, bitmap: s2 },
      ],
    });

    expect(stitched).not.toBeNull();
    expect(stitched!.width).toBe(4);
    expect(stitched!.height).toBe(500);
    expect(stitched!.capturedCssHeight).toBe(250);
    expect([stitched!.bgra[0], stitched!.bgra[1], stitched!.bgra[2]]).toEqual([0, 0, 255]);
    const row200 = 200 * 4 * 4;
    expect([stitched!.bgra[row200], stitched!.bgra[row200 + 1], stitched!.bgra[row200 + 2]]).toEqual([0, 255, 0]);
    const row400 = 400 * 4 * 4;
    expect([stitched!.bgra[row400], stitched!.bgra[row400 + 1], stitched!.bgra[row400 + 2]]).toEqual([255, 0, 0]);
  });

  it("enforces state machine guards (abort, privacy_locked, URL drift) and always runs finally restore (F2, F5, F7)", async () => {
    const origin = "http://127.0.0.1:43210";
    let mainUrl = `${origin}/`;
    let restoredCount = 0;
    let probeRetainedCandidate = false;
    let stepCount = 0;
    let guardAllowed = true;
    const ac = new AbortController();
    const makeWin = (behavior: "abort_on_step2" | "privacy_flip" | "url_drift" | "busy"): WindowAdapter => {
      const mainFrame: FrameAdapter & { framesInSubtree: FrameAdapter[] } = {
        url: mainUrl,
        isDestroyed: () => false,
        framesInSubtree: [],
        executeJavaScript: async (code: string) => {
          if (code.includes("iframes = []")) {
            return { vw: 800, vh: 500, iframes: [] };
          }
          if (code.includes("MIN_OVERFLOW")) {
            probeRetainedCandidate = code.endsWith("(true)");
            return {
              available: true,
              vw: 800,
              vh: 500,
              mode: "element",
              rect: { x: 0, y: 0, width: 800, height: 500 },
              clientWidth: 800,
              clientHeight: 500,
              scrollHeight: 1500,
              isInfiniteStream: false,
              hasStickyHeader: true,
            };
          }
          if (code.includes("__arkmeLongCapCandidate")) {
            if (code.includes("s.overlayEls || []") && code.includes("finally")) {
              restoredCount += 1;
              return undefined;
            }
            if (code.includes("origScrollTop") && code.includes("overlayEls")) {
              if (behavior === "busy") return { ok: false, busy: true };
              return { ok: true, initialScrollHeight: 1500 };
            }
          }
          if (code.includes("readPos")) {
            stepCount += 1;
            if (behavior === "abort_on_step2" && stepCount === 2) {
              ac.abort();
            }
            if (behavior === "privacy_flip" && stepCount === 2) {
              guardAllowed = false;
            }
            if (behavior === "url_drift" && stepCount === 2) {
              mainUrl = `${origin}/other`;
              mainFrame.url = mainUrl;
            }
            return { actualTop: (stepCount - 1) * 500, scrollHeightNow: 1500 };
          }
          return null;
        },
      };
      mainFrame.framesInSubtree = [mainFrame];
      return {
        isDestroyed: () => false,
        webContents: {
          id: 1,
          isDestroyed: () => false,
          getURL: () => mainUrl,
          mainFrame,
          capturePage: async () => makeMockCaptureImage(800, 500, solidBgra(800, 500, 10, 20, 30)),
        },
      };
    };

    // Probe passes retainCandidate=false (never stores candidate ref in window)
    const probeRes = await probeWindowLongCapture(makeWin("abort_on_step2"), origin);
    expect(probeRes.available).toBe(true);
    expect(probeRetainedCandidate).toBe(false);

    // Mid-capture abort restores session
    const abortRes = await captureWindowLongScreenshot({
      win: makeWin("abort_on_step2"),
      expectedOrigin: origin,
      captureId: "cid-abort",
      signal: ac.signal,
      isGuardValid: () => true,
    });
    expect(abortRes.ok).toBe(false);
    expect(abortRes.code).toBe("cancelled");
    expect(restoredCount).toBe(1);

    // Mid-capture privacy lock flip aborts and restores
    stepCount = 0;
    const privRes = await captureWindowLongScreenshot({
      win: makeWin("privacy_flip"),
      expectedOrigin: origin,
      captureId: "cid-priv",
      signal: new AbortController().signal,
      isGuardValid: () => guardAllowed,
    });
    expect(privRes.ok).toBe(false);
    expect(privRes.code).toBe("privacy_locked");
    expect(restoredCount).toBe(2);

    // Mid-capture URL drift aborts and restores
    stepCount = 0;
    mainUrl = `${origin}/`;
    const driftRes = await captureWindowLongScreenshot({
      win: makeWin("url_drift"),
      expectedOrigin: origin,
      captureId: "cid-drift",
      signal: new AbortController().signal,
      isGuardValid: () => true,
    });
    expect(driftRes.ok).toBe(false);
    expect(driftRes.code).toBe("page_changed");
    expect(restoredCount).toBe(3);

    // Busy session still attempts idempotent scoped restore (which no-ops in real frame when captureId mismatches)
    const busyRes = await captureWindowLongScreenshot({
      win: makeWin("busy"),
      expectedOrigin: origin,
      captureId: "cid-busy",
      signal: new AbortController().signal,
      isGuardValid: () => true,
    });
    expect(busyRes.ok).toBe(false);
    expect(busyRes.code).toBe("capture_busy");
    expect(restoredCount).toBe(4);
  });

  it("completes multi-slice success capture, catches probe rejection cleanly, detects forward scroll jump, and blocks ok:true if lock flips during finally restore (F1, F5, F7, F10, F12)", async () => {
    const origin = "http://127.0.0.1:43210";
    const buildWin = (opts: {
      probeReject?: boolean;
      jumpAtStep2?: boolean;
      onRestore?: () => void;
    }): WindowAdapter => {
      let step = 0;
      const frame: FrameAdapter & { framesInSubtree: FrameAdapter[] } = {
        url: `${origin}/`,
        isDestroyed: () => false,
        framesInSubtree: [],
        executeJavaScript: async (code: string) => {
          if (code.includes("iframes = []")) {
            if (opts.probeReject) throw new Error("Render frame was disposed");
            return { vw: 400, vh: 300, iframes: [] };
          }
          if (code.includes("MIN_OVERFLOW")) {
            return {
              available: true,
              mode: "document",
              rect: { x: 0, y: 0, width: 400, height: 300 },
              scrollHeight: 900,
              isInfiniteStream: false,
              hasStickyHeader: true,
            };
          }
          if (code.includes("s.overlayEls || []") && code.includes("finally")) {
            opts.onRestore?.();
            return undefined;
          }
          if (code.includes("origScrollTop") && code.includes("overlayEls")) {
            return { ok: true, initialScrollHeight: 900 };
          }
          if (code.includes("readPos")) {
            step += 1;
            if (opts.jumpAtStep2 && step === 2) {
              return { actualTop: 450, scrollHeightNow: 900 };
            }
            return { actualTop: (step - 1) * 300, scrollHeightNow: 900 };
          }
          return null;
        },
      };
      frame.framesInSubtree = [frame];
      return {
        isDestroyed: () => false,
        webContents: {
          id: 1,
          isDestroyed: () => false,
          getURL: () => `${origin}/`,
          mainFrame: frame,
          capturePage: async () => makeMockCaptureImage(400, 300, solidBgra(400, 300, 10, 80, 120)),
        },
      };
    };

    // 1. Success path (3 slices = 900px)
    const okRes = await captureWindowLongScreenshot({
      win: buildWin({}),
      expectedOrigin: origin,
      captureId: "cid-ok",
      signal: new AbortController().signal,
      isGuardValid: () => true,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.width).toBe(400);
    expect(okRes.height).toBe(900);
    expect(okRes.slices).toBe(3);
    expect(okRes.dataUrl?.startsWith("data:image/png;base64,")).toBe(true);

    // 2. Probe reject returns structured capture_failed (never unhandled rejection)
    const rejectRes = await captureWindowLongScreenshot({
      win: buildWin({ probeReject: true }),
      expectedOrigin: origin,
      captureId: "cid-reject",
      signal: new AbortController().signal,
      isGuardValid: () => true,
    });
    expect(rejectRes.ok).toBe(false);
    expect(rejectRes.code).toBe("capture_failed");

    // 3. Forward scroll jump (> capturedEndCss + 1) triggers truncatedReason='scroll_discontinuity'
    const jumpRes = await captureWindowLongScreenshot({
      win: buildWin({ jumpAtStep2: true }),
      expectedOrigin: origin,
      captureId: "cid-jump",
      signal: new AbortController().signal,
      isGuardValid: () => true,
    });
    expect(jumpRes.ok).toBe(true);
    expect(jumpRes.truncated).toBe(true);
    expect(jumpRes.truncatedReason).toBe("scroll_discontinuity");
    expect(jumpRes.capturedCssHeight).toBe(300);

    // 3b. First slice unable to scroll back to 0 must fail cleanly with scroll_discontinuity (never fabricate full capture)
    const winSnapStart = buildWin({});
    const origExec = winSnapStart.webContents.mainFrame.executeJavaScript;
    winSnapStart.webContents.mainFrame.executeJavaScript = async (code: string, ug?: boolean) => {
      const r = await origExec(code, ug);
      if (code.includes("readPos")) {
        return { actualTop: 200, scrollHeightNow: 900 };
      }
      return r;
    };
    const snapStartRes = await captureWindowLongScreenshot({
      win: winSnapStart,
      expectedOrigin: origin,
      captureId: "cid-snap-start",
      signal: new AbortController().signal,
      isGuardValid: () => true,
    });
    expect(snapStartRes.ok).toBe(false);
    expect(snapStartRes.code).toBe("scroll_discontinuity");

    // 4. Privacy lock flipping during async finally RESTORE blocks ok:true delivery
    let allow = true;
    const postFlipRes = await captureWindowLongScreenshot({
      win: buildWin({
        onRestore: () => {
          allow = false;
        },
      }),
      expectedOrigin: origin,
      captureId: "cid-post-flip",
      signal: new AbortController().signal,
      isGuardValid: () => allow,
    });
    expect(postFlipRes.ok).toBe(false);
    expect(postFlipRes.code).toBe("privacy_locked");

    // 5. PNG raw size > 17 MiB downscales until within budget
    let encodeCalls = 0;
    const budgeted = encodeStitchedPngWithBudget({
      bgra: Buffer.alloc(400 * 400 * 4),
      width: 400,
      height: 400,
      preScaledByBudget: false,
      pngEncoder: (_bgra, w) => {
        encodeCalls += 1;
        return w > 320 ? Buffer.alloc(18 * 1024 * 1024) : Buffer.alloc(1024);
      },
      imageResizer: (_bgra, _w, _h, tw, th) => ({
        bgra: Buffer.alloc(tw * th * 4),
        width: tw,
        height: th,
      }),
    });
    expect(encodeCalls).toBe(2);
    expect(budgeted.budgetScaled).toBe(true);
    expect(budgeted.width).toBe(312);
  });
});
