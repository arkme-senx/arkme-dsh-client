// PARITY_SPEC: docs/feature-parity/arko-desktop-floating-companion.md
import { nativeImage, type BrowserWindow } from "electron";
import { encodeOpaqueBgraPng } from "./screenshot-fast-png.js";

export const DEFAULT_LONG_CAPTURE_MAX_SCREENS = 8;
export const MAX_LONG_CAPTURE_SCREENS = 8;
export const MAX_LONG_CAPTURE_CSS_HEIGHT = 12_000;
export const MAX_STITCHED_HEIGHT_PX = 12_000;
export const MAX_STITCHED_PIXELS = 36_000_000;
export const MAX_STITCHED_PNG_RAW_BYTES = 17 * 1024 * 1024;
export const MAX_STITCHED_BASE64_BYTES = 24 * 1024 * 1024;
export const MIN_SCROLL_OVERFLOW_CSS_PX = 48;
const STEP_EXEC_TIMEOUT_MS = 5000;
const CLEANUP_EXEC_TIMEOUT_MS = 1500;

export interface DipRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LongCaptureProbeResult {
  available: boolean;
  frameKind?: "main" | "miniapp-iframe" | "subframe";
  mode?: "document" | "element";
  clientWidth?: number;
  clientHeight?: number;
  scrollHeight?: number;
  estimatedPages?: number;
  isInfiniteStream?: boolean;
  hasStickyHeader?: boolean;
  reason?: string;
}

export interface LongCaptureProgressEvent {
  captureId: string;
  phase: "probing" | "capturing" | "stitching" | "encoding";
  currentSlice: number;
  totalSlices: number;
}

export interface LongCaptureResult {
  ok: boolean;
  base64?: string;
  dataUrl?: string;
  width?: number;
  height?: number;
  slices?: number;
  totalCssHeight?: number;
  capturedCssHeight?: number;
  truncated?: boolean;
  truncatedReason?: "height_cap" | "pixel_budget" | "infinite_stream" | "size_cap" | "scroll_discontinuity";
  isInfiniteStream?: boolean;
  hasStickyHeader?: boolean;
  frameKind?: "main" | "miniapp-iframe" | "subframe";
  code?: string;
  error?: string;
}

export interface SliceCopyWindow {
  skipCss: number;
  copyCss: number;
  srcStartRow: number;
  copyRows: number;
  nextCapturedEndCss: number;
}

export interface BgraSliceInput {
  actualScrollTopCss: number;
  viewportCssHeight: number;
  pxWidth: number;
  pxHeight: number;
  bitmap: Buffer;
}

export interface FrameAdapter {
  url: string;
  isDestroyed(): boolean;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
}

export interface CaptureImageAdapter {
  getSize(): { width: number; height: number };
  toBitmap(): Buffer;
  toPNG(): Buffer;
  resize(options: { width: number; height: number; quality?: "good" | "best" | "better" }): CaptureImageAdapter;
}

export interface WindowAdapter {
  isDestroyed(): boolean;
  webContents: {
    id: number;
    isDestroyed(): boolean;
    getURL(): string;
    mainFrame: FrameAdapter & { framesInSubtree: readonly FrameAdapter[] };
    capturePage(rect?: DipRect): Promise<CaptureImageAdapter>;
  };
}

/**
 * Only allow probing/scrolling the app's own origin or isolated loopback MiniApp preview frames.
 * External origins or non-HTTP schemes are strictly rejected.
 */
export function isTrustedLongCaptureFrameUrl(
  frameUrl: string | null | undefined,
  expectedOrigin: string | null,
): boolean {
  if (!frameUrl || !expectedOrigin) return false;
  try {
    const parsed = new URL(frameUrl);
    if (parsed.origin === expectedOrigin) return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]") &&
      parsed.pathname.startsWith("/miniapp-preview/")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function clampDipRect(
  raw: { x: number; y: number; width: number; height: number },
  bounds: { width: number; height: number },
): DipRect | null {
  const maxW = Math.floor(bounds.width);
  const maxH = Math.floor(bounds.height);
  if (maxW < 120 || maxH < 120) return null;
  const x = Math.max(0, Math.min(maxW - 1, Math.round(raw.x)));
  const y = Math.max(0, Math.min(maxH - 1, Math.round(raw.y)));
  const width = Math.max(0, Math.min(maxW - x, Math.round(raw.width)));
  const height = Math.max(0, Math.min(maxH - y, Math.round(raw.height)));
  if (width < 120 || height < 120) return null;
  return { x, y, width, height };
}

/**
 * Computes exact copy rows using cumulative rounded pixel endpoints to prevent
 * +/-1px seam drift under fractional DPR scaling (1.25x, 1.5x on Windows).
 */
export function computeSliceCopyWindow(input: {
  actualScrollTopCss: number;
  viewportCssHeight: number;
  capturedEndCss: number;
  maxCaptureCssHeight: number;
  slicePxHeight: number;
}): SliceCopyWindow | null {
  const { actualScrollTopCss, viewportCssHeight, capturedEndCss, maxCaptureCssHeight, slicePxHeight } = input;
  if (viewportCssHeight <= 0 || slicePxHeight <= 0) return null;
  const sliceVisibleEndCss = Math.min(maxCaptureCssHeight, actualScrollTopCss + viewportCssHeight);
  const nextCapturedEndCss = Math.max(capturedEndCss, sliceVisibleEndCss);
  const copyCss = nextCapturedEndCss - capturedEndCss;
  if (copyCss <= 0.5) return null;

  const skipCss = Math.max(0, capturedEndCss - actualScrollTopCss);
  if (actualScrollTopCss > capturedEndCss + 1) return null;
  const cssToPx = slicePxHeight / viewportCssHeight;
  const srcStartRow = Math.max(0, Math.min(slicePxHeight - 1, Math.round(skipCss * cssToPx)));
  const cumBefore = Math.round(capturedEndCss * cssToPx);
  const cumAfter = Math.round(nextCapturedEndCss * cssToPx);
  const copyRows = Math.max(1, Math.min(slicePxHeight - srcStartRow, Math.max(1, cumAfter - cumBefore)));
  return {
    skipCss,
    copyCss,
    srcStartRow,
    copyRows,
    nextCapturedEndCss,
  };
}

export function computeStitchedOutputDimensions(input: {
  nativePxWidth: number;
  nativePxHeight: number;
  maxHeightPx?: number;
  maxPixels?: number;
}): { width: number; height: number; scale: number; constrainedByBudget: boolean } {
  const maxHeightPx = input.maxHeightPx ?? MAX_STITCHED_HEIGHT_PX;
  const maxPixels = input.maxPixels ?? MAX_STITCHED_PIXELS;
  const w = Math.max(1, Math.floor(input.nativePxWidth));
  const h = Math.max(1, Math.floor(input.nativePxHeight));
  const heightScale = h > maxHeightPx ? maxHeightPx / h : 1;
  const areaScale = w * h > maxPixels ? Math.sqrt(maxPixels / (w * h)) : 1;
  const scale = Math.min(1, heightScale, areaScale);
  return {
    width: Math.max(1, Math.floor(w * scale)),
    height: Math.max(1, Math.floor(h * scale)),
    scale,
    constrainedByBudget: scale < 0.999,
  };
}

export function stitchBgraSlices(input: {
  slices: readonly BgraSliceInput[];
  maxCaptureCssHeight: number;
}): { bgra: Buffer; width: number; height: number; capturedCssHeight: number } | null {
  if (input.slices.length === 0) return null;
  const targetPxWidth = input.slices[0]!.pxWidth;
  if (targetPxWidth <= 0) return null;

  let capturedEndCss = 0;
  const segments: Array<{ bitmap: Buffer; pxWidth: number; srcStartRow: number; copyRows: number }> = [];
  let totalRows = 0;

  for (const slice of input.slices) {
    if (slice.pxWidth <= 0 || slice.pxHeight <= 0) continue;
    if (slice.bitmap.length < slice.pxWidth * slice.pxHeight * 4) continue;
    const win = computeSliceCopyWindow({
      actualScrollTopCss: slice.actualScrollTopCss,
      viewportCssHeight: slice.viewportCssHeight,
      capturedEndCss,
      maxCaptureCssHeight: input.maxCaptureCssHeight,
      slicePxHeight: slice.pxHeight,
    });
    if (!win) continue;
    segments.push({
      bitmap: slice.bitmap,
      pxWidth: slice.pxWidth,
      srcStartRow: win.srcStartRow,
      copyRows: win.copyRows,
    });
    totalRows += win.copyRows;
    capturedEndCss = win.nextCapturedEndCss;
  }

  if (segments.length === 0 || totalRows <= 0) return null;
  const stride = targetPxWidth * 4;
  const bgra = Buffer.alloc(stride * totalRows);
  let destRow = 0;
  for (const seg of segments) {
    const segStride = seg.pxWidth * 4;
    const rowCopyBytes = Math.min(stride, segStride);
    for (let r = 0; r < seg.copyRows; r++) {
      const srcOffset = (seg.srcStartRow + r) * segStride;
      const dstOffset = (destRow + r) * stride;
      seg.bitmap.copy(bgra, dstOffset, srcOffset, srcOffset + rowCopyBytes);
    }
    destRow += seg.copyRows;
  }
  return {
    bgra,
    width: targetPxWidth,
    height: totalRows,
    capturedCssHeight: Math.round(capturedEndCss),
  };
}

export function encodeStitchedPngWithBudget(stitched: {
  bgra: Buffer;
  width: number;
  height: number;
  preScaledByBudget: boolean;
  pngEncoder?: (bgra: Buffer, width: number, height: number) => Buffer;
  imageResizer?: (bgra: Buffer, width: number, height: number, targetW: number, targetH: number) => {
    bgra: Buffer;
    width: number;
    height: number;
  };
}): { png: Buffer; width: number; height: number; budgetScaled: boolean } {
  const dims = computeStitchedOutputDimensions({
    nativePxWidth: stitched.width,
    nativePxHeight: stitched.height,
  });

  const encodeAtSize = (bgra: Buffer, w: number, h: number): Buffer => {
    if (stitched.pngEncoder) return stitched.pngEncoder(bgra, w, h);
    const fast = encodeOpaqueBgraPng(bgra, w, h);
    if (fast) return fast;
    return nativeImage.createFromBitmap(bgra, { width: w, height: h }).toPNG();
  };

  const resizeAtSize = (bgra: Buffer, w: number, h: number, tw: number, th: number) => {
    if (stitched.imageResizer) return stitched.imageResizer(bgra, w, h, tw, th);
    const resized = nativeImage.createFromBitmap(bgra, { width: w, height: h }).resize({
      width: tw,
      height: th,
      quality: "good",
    });
    const sz = resized.getSize();
    return { bgra: resized.toBitmap(), width: sz.width, height: sz.height };
  };

  let curBgra = stitched.bgra;
  let curW = stitched.width;
  let curH = stitched.height;
  if (dims.scale < 0.999) {
    const scaled = resizeAtSize(curBgra, curW, curH, dims.width, dims.height);
    curBgra = scaled.bgra;
    curW = scaled.width;
    curH = scaled.height;
  }

  let png = encodeAtSize(curBgra, curW, curH);
  let budgetScaled = stitched.preScaledByBudget || dims.constrainedByBudget;
  for (const factor of [0.78, 0.6, 0.45]) {
    if (png.length <= MAX_STITCHED_PNG_RAW_BYTES) break;
    budgetScaled = true;
    const targetW = Math.max(120, Math.round(dims.width * factor));
    const targetH = Math.max(120, Math.round(dims.height * factor));
    const scaled = resizeAtSize(curBgra, curW, curH, targetW, targetH);
    curBgra = scaled.bgra;
    curW = scaled.width;
    curH = scaled.height;
    png = encodeAtSize(curBgra, curW, curH);
  }

  return { png, width: curW, height: curH, budgetScaled };
}

function raceWithTimeoutAndAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  label: string,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

// ---------------- Frame Scripts (executed in MainFrame / Trusted Subframes) ----------------

const MAIN_FRAME_LAYOUT_SCRIPT = `(() => {
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const iframes = [];
  const list = document.querySelectorAll('iframe');
  for (const frame of list) {
    if (frame.closest('[data-arko-companion="true"]')) continue;
    const st = getComputedStyle(frame);
    if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0.05) continue;
    const r = frame.getBoundingClientRect();
    const scaleX = r.width > 0 && frame.offsetWidth > 0 ? r.width / frame.offsetWidth : 1;
    const scaleY = r.height > 0 && frame.offsetHeight > 0 ? r.height / frame.offsetHeight : 1;
    const bl = frame.clientLeft || 0;
    const bt = frame.clientTop || 0;
    const cw = (frame.clientWidth || Math.max(0, r.width / scaleX - bl * 2)) * scaleX;
    const ch = (frame.clientHeight || Math.max(0, r.height / scaleY - bt * 2)) * scaleY;
    const left = r.left + bl * scaleX;
    const top = r.top + bt * scaleY;
    const x1 = Math.max(0, left), y1 = Math.max(0, top);
    const x2 = Math.min(vw, left + cw), y2 = Math.min(vh, top + ch);
    const w = x2 - x1, h = y2 - y1;
    if (w < 180 || h < 180) continue;
    const samplePts = [
      [x1 + w * 0.5, y1 + h * 0.5],
      [x1 + w * 0.25, y1 + h * 0.35],
      [x1 + w * 0.75, y1 + h * 0.65],
    ];
    let unobstructed = false;
    for (const [px, py] of samplePts) {
      const stack = (document.elementsFromPoint ? document.elementsFromPoint(px, py) : [])
        .filter(el => !el.closest('[data-arko-companion="true"]'));
      if (stack.length > 0 && stack[0] === frame) {
        unobstructed = true;
        break;
      }
    }
    if (!unobstructed) continue;
    const src = frame.src || frame.getAttribute('src') || '';
    iframes.push({
      src,
      rect: { x: x1, y: y1, width: w, height: h },
      scaleX,
      scaleY,
      area: w * h,
      isMiniAppPreview: /\\/miniapp-preview\\//.test(src),
    });
  }
  iframes.sort((a, b) => (Number(b.isMiniAppPreview) - Number(a.isMiniAppPreview)) || (b.area - a.area));
  return { vw, vh, iframes };
})()`;

const FRAME_PROBE_SCROLL_SCRIPT = `(retainCandidate) => {
  const MIN_OVERFLOW = ${MIN_SCROLL_OVERFLOW_CSS_PX};
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const isVisible = (el) => {
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0.05) return false;
    return true;
  };
  const findTopModal = () => {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-miniapp-settings-panel="true"]'))
      .filter(el => !el.closest('[data-arko-companion="true"]') && isVisible(el));
    let best = null;
    let bestScore = -1;
    for (const d of dialogs) {
      if (d.querySelector('iframe')) continue;
      const r = d.getBoundingClientRect();
      const w = Math.min(vw, r.right) - Math.max(0, r.left);
      const h = Math.min(vh, r.bottom) - Math.max(0, r.top);
      if (w < 200 || h < 180) continue;
      const zi = parseInt(getComputedStyle(d).zIndex || '0', 10) || 0;
      const score = zi * 10000 + w * h;
      if (score > bestScore) { bestScore = score; best = d; }
    }
    return best;
  };

  const modalRoot = findTopModal();
  const candidates = [];
  const docEl = document.scrollingElement || document.documentElement;
  if (!modalRoot && docEl) {
    const ov = docEl.scrollHeight - vh;
    if (ov >= MIN_OVERFLOW && vw >= 180 && vh >= 160) {
      candidates.push({
        el: docEl,
        mode: 'document',
        rect: { x: 0, y: 0, width: vw, height: vh },
        scrollHeight: docEl.scrollHeight,
        clientHeight: vh,
        overflow: ov,
        score: vw * vh * Math.log(1 + ov),
      });
    }
  }

  const root = modalRoot || document.body;
  if (root) {
    const nodes = modalRoot ? [modalRoot, ...modalRoot.querySelectorAll('*')] : root.querySelectorAll('*');
    const maxScan = Math.min(nodes.length, 6000);
    for (let i = 0; i < maxScan; i++) {
      const el = nodes[i];
      if (!el || el === docEl || el === document.body || el.closest('[data-arko-companion="true"]')) continue;
      const st = getComputedStyle(el);
      if (st.overflowY !== 'auto' && st.overflowY !== 'scroll' && st.overflowY !== 'overlay') continue;
      if (st.display === 'none' || st.visibility === 'hidden') continue;
      const sh = el.scrollHeight, ch = el.clientHeight;
      const ov = sh - ch;
      if (ov < MIN_OVERFLOW || ch < 160) continue;
      const r = el.getBoundingClientRect();
      const elScaleX = r.width > 0 && el.offsetWidth > 0 ? r.width / el.offsetWidth : 1;
      const elScaleY = r.height > 0 && el.offsetHeight > 0 ? r.height / el.offsetHeight : 1;
      const cl = (el.clientLeft || 0) * elScaleX;
      const ct = (el.clientTop || 0) * elScaleY;
      const cw = (el.clientWidth || Math.max(0, r.width / elScaleX)) * elScaleX;
      const chScaled = (el.clientHeight || Math.max(0, r.height / elScaleY)) * elScaleY;
      const contentLeft = r.left + cl;
      const contentTop = r.top + ct;
      const x1 = Math.max(0, contentLeft), y1 = Math.max(0, contentTop);
      const x2 = Math.min(vw, contentLeft + cw), y2 = Math.min(vh, contentTop + chScaled);
      const w = x2 - x1, h = y2 - y1;
      if (w < 180 || h < 160) continue;
      const isStream = Boolean(
        el.closest('[data-arkme-windowed-timeline], [role="feed"], [data-virtual-list]') ||
        el.querySelector('[data-arkme-windowed-timeline], [role="feed"]')
      );
      candidates.push({
        el,
        mode: 'element',
        rect: { x: x1, y: y1, width: w, height: h },
        viewportCssH: Math.min(ch, Math.round(h / Math.max(0.25, elScaleY))),
        scaleY: elScaleY,
        scrollHeight: sh,
        clientHeight: ch,
        overflow: ov,
        isStream,
        score: w * h * Math.log(1 + ov) * (el.closest('[role="dialog"], [data-miniapp-settings-panel="true"]') ? 1.5 : 1),
      });
    }
  }

  if (candidates.length === 0) {
    return { available: false, vw, vh };
  }
  candidates.sort((a, b) => b.score - a.score);
  const chosen = candidates[0];
  let hasSticky = false;
  try {
    const scope = document.body || chosen.el;
    if (scope) {
      const kids = scope.querySelectorAll('*');
      const lim = Math.min(kids.length, 6000);
      for (let i = 0; i < lim; i++) {
        const pos = getComputedStyle(kids[i]).position;
        if (pos === 'sticky' || pos === 'fixed') { hasSticky = true; break; }
      }
    }
  } catch {}
  const isInfiniteStream = Boolean(chosen.isStream) || Boolean(
    chosen.el.closest && chosen.el.closest('[data-arkme-windowed-timeline], [role="feed"]')
  );
  if (retainCandidate) {
    window.__arkmeLongCapCandidate = chosen.el;
    window.__arkmeLongCapMode = chosen.mode;
  }
  return {
    available: true,
    vw,
    vh,
    mode: chosen.mode,
    rect: chosen.rect,
    viewportCssH: chosen.viewportCssH ?? Math.round(chosen.rect.height),
    scaleY: chosen.scaleY ?? 1,
    clientWidth: Math.round(chosen.rect.width),
    clientHeight: Math.round(chosen.rect.height),
    scrollHeight: Math.round(chosen.scrollHeight),
    isInfiniteStream,
    hasStickyHeader: hasSticky,
  };
}`;

const START_CAPTURE_SESSION_SCRIPT = `(captureId) => {
  const existing = window.__arkmeLongCapSession;
  if (existing && existing.captureId !== captureId) {
    return { ok: false, busy: true };
  }
  const el = window.__arkmeLongCapCandidate;
  if (!el) return { ok: false };
  const mode = window.__arkmeLongCapMode === 'document' ? 'document' : 'element';
  const origScrollTop = mode === 'document' ? (window.scrollY || el.scrollTop || 0) : el.scrollTop;
  const origBehavior = el.style ? el.style.getPropertyValue('scroll-behavior') : '';
  const origPriority = el.style ? el.style.getPropertyPriority('scroll-behavior') : '';
  const origScrollbar = el.style ? el.style.getPropertyValue('scrollbar-width') : '';
  const origScrollbarPrio = el.style ? el.style.getPropertyPriority('scrollbar-width') : '';
  if (el.style) {
    el.style.setProperty('scroll-behavior', 'auto', 'important');
    el.style.setProperty('scrollbar-width', 'none', 'important');
  }
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const elRect = mode === 'document' ? { left: 0, top: 0, right: vw, bottom: vh } : el.getBoundingClientRect();
  const overlayEls = [];
  try {
    // Scan full document (including fixed toolbars/fabs near end of DOM or sibling modal headers) up to 12000 nodes
    const scanRoot = (mode === 'element' && el.closest && el.closest('[role="dialog"], [aria-modal="true"]'))
      || document.body
      || el;
    if (scanRoot) {
      const all = scanRoot.querySelectorAll('*');
      const lim = Math.min(all.length, 12000);
      for (let i = 0; i < lim; i++) {
        const node = all[i];
        if (!node || node === el || node.contains(el) || node.closest('[data-arko-companion="true"]')) continue;
        const st = getComputedStyle(node);
        if (st.position === 'sticky' && (mode === 'document' || el.contains(node))) {
          overlayEls.push([node, node.style.getPropertyValue('visibility'), node.style.getPropertyPriority('visibility')]);
        } else if (st.position === 'fixed') {
          const nr = node.getBoundingClientRect();
          const overlapsTarget = nr.right > elRect.left && nr.left < elRect.right && nr.bottom > elRect.top && nr.top < elRect.bottom;
          if (overlapsTarget && nr.width > 0 && nr.height > 0 && (nr.height <= vh * 0.45 || nr.width <= vw * 0.45)) {
            overlayEls.push([node, node.style.getPropertyValue('visibility'), node.style.getPropertyPriority('visibility')]);
          }
        }
      }
    }
  } catch {}
  window.__arkmeLongCapSession = {
    captureId,
    el,
    mode,
    origScrollTop,
    origBehavior,
    origPriority,
    origScrollbar,
    origScrollbarPrio,
    overlayEls,
    overlayHidden: false,
  };
  return { ok: true, initialScrollHeight: Math.round(el.scrollHeight) };
}`;

const SCROLL_STEP_SCRIPT = `(captureId, targetTop, hideOverlays) => {
  const s = window.__arkmeLongCapSession;
  if (!s || s.captureId !== captureId || !s.el) return null;
  if (hideOverlays && !s.overlayHidden) {
    for (const [node] of s.overlayEls) {
      try { node.style.setProperty('visibility', 'hidden', 'important'); } catch {}
    }
    s.overlayHidden = true;
  } else if (!hideOverlays && s.overlayHidden) {
    for (const [node, val, prio] of s.overlayEls) {
      try {
        if (val) node.style.setProperty('visibility', val, prio);
        else node.style.removeProperty('visibility');
      } catch {}
    }
    s.overlayHidden = false;
  }
  if (s.mode === 'document') {
    window.scrollTo(0, targetTop);
    s.el.scrollTop = targetTop;
  } else {
    s.el.scrollTop = targetTop;
  }
  const readPos = () => {
    const actualTop = s.mode === 'document'
      ? (window.scrollY || s.el.scrollTop || 0)
      : s.el.scrollTop;
    return {
      actualTop: Math.round(actualTop),
      scrollHeightNow: Math.round(s.el.scrollHeight),
    };
  };
  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(readPos());
    };
    const fallback = setTimeout(finish, 320);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      setTimeout(() => {
        clearTimeout(fallback);
        finish();
      }, 75);
    }));
  });
}`;

const RESTORE_CAPTURE_SESSION_SCRIPT = `(captureId) => {
  const s = window.__arkmeLongCapSession;
  if (!s || s.captureId !== captureId) return;
  try {
    for (const [node, val, prio] of s.overlayEls || []) {
      try {
        if (val) node.style.setProperty('visibility', val, prio);
        else node.style.removeProperty('visibility');
      } catch {}
    }
    if (s.el) {
      if (s.mode === 'document') {
        window.scrollTo(0, s.origScrollTop || 0);
        s.el.scrollTop = s.origScrollTop || 0;
      } else {
        s.el.scrollTop = s.origScrollTop || 0;
      }
      if (s.el.style) {
        if (s.origBehavior) s.el.style.setProperty('scroll-behavior', s.origBehavior, s.origPriority || '');
        else s.el.style.removeProperty('scroll-behavior');
        if (s.origScrollbar) s.el.style.setProperty('scrollbar-width', s.origScrollbar, s.origScrollbarPrio || '');
        else s.el.style.removeProperty('scrollbar-width');
      }
    }
  } finally {
    if (window.__arkmeLongCapSession && window.__arkmeLongCapSession.captureId === captureId) {
      delete window.__arkmeLongCapSession;
    }
    delete window.__arkmeLongCapCandidate;
    delete window.__arkmeLongCapMode;
  }
}`;

interface ResolvedTarget {
  frame: FrameAdapter;
  frameKind: "main" | "miniapp-iframe" | "subframe";
  hostIframeSrc?: string;
  scaleY: number;
  viewportCssH: number;
  mode: "document" | "element";
  captureRect: DipRect;
  clientWidth: number;
  clientHeight: number;
  scrollHeight: number;
  isInfiniteStream: boolean;
  hasStickyHeader: boolean;
}

export function matchSubframeBySrc<T extends { url: string }>(
  frames: readonly T[],
  iframeSrc: string,
  expectedOrigin: string | null,
): T | null {
  const trusted = frames.filter((f) => isTrustedLongCaptureFrameUrl(f.url, expectedOrigin));
  if (!iframeSrc) return null;
  const exact = trusted.find((f) => f.url === iframeSrc);
  if (exact) return exact;
  try {
    const targetUrl = new URL(iframeSrc);
    const sameOriginPath = trusted.filter((f) => {
      try {
        const fu = new URL(f.url);
        return fu.origin === targetUrl.origin && fu.pathname === targetUrl.pathname;
      } catch {
        return false;
      }
    });
    if (sameOriginPath.length === 1) return sameOriginPath[0]!;
    const sameOrigin = trusted.filter((f) => {
      try {
        return new URL(f.url).origin === targetUrl.origin;
      } catch {
        return false;
      }
    });
    if (sameOrigin.length === 1) return sameOrigin[0]!;
  } catch {
    // ignore invalid URL
  }
  return null;
}

async function resolveScrollTargetInWindow(
  win: WindowAdapter,
  expectedOrigin: string | null,
  retainCandidate: boolean,
  signal?: AbortSignal,
): Promise<ResolvedTarget | null> {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return null;
  const mainFrame = win.webContents.mainFrame;
  if (!isTrustedLongCaptureFrameUrl(mainFrame.url, expectedOrigin)) return null;

  const layout = (await raceWithTimeoutAndAbort(
    mainFrame.executeJavaScript(MAIN_FRAME_LAYOUT_SCRIPT, true),
    signal,
    STEP_EXEC_TIMEOUT_MS,
    "probe-main-layout",
  )) as {
    vw: number;
    vh: number;
    iframes: Array<{ src: string; rect: DipRect; scaleX?: number; scaleY?: number; area: number; isMiniAppPreview: boolean }>;
  };

  const allSubframes = mainFrame.framesInSubtree.filter((f) => f !== mainFrame);

  for (const iframeInfo of layout.iframes) {
    if (signal?.aborted) throw new Error("aborted");
    const matched = matchSubframeBySrc(allSubframes, iframeInfo.src, expectedOrigin);
    if (!matched || matched.isDestroyed()) continue;
    try {
      const probe = (await raceWithTimeoutAndAbort(
        matched.executeJavaScript(`(${FRAME_PROBE_SCROLL_SCRIPT})(${JSON.stringify(retainCandidate)})`, true),
        signal,
        STEP_EXEC_TIMEOUT_MS,
        "probe-subframe",
      )) as {
        available: boolean;
        mode?: "document" | "element";
        rect?: DipRect;
        viewportCssH?: number;
        scaleY?: number;
        scrollHeight?: number;
        isInfiniteStream?: boolean;
        hasStickyHeader?: boolean;
      };
      if (probe?.available && probe.rect) {
        const sx = iframeInfo.scaleX ?? 1;
        const sy = iframeInfo.scaleY ?? 1;
        const elSy = probe.scaleY ?? 1;
        const offsetX = probe.rect.x * sx;
        const offsetY = probe.rect.y * sy;
        const mapped = clampDipRect(
          {
            x: iframeInfo.rect.x + offsetX,
            y: iframeInfo.rect.y + offsetY,
            width: Math.min(Math.max(0, iframeInfo.rect.width - offsetX), probe.rect.width * sx),
            height: Math.min(Math.max(0, iframeInfo.rect.height - offsetY), probe.rect.height * sy),
          },
          { width: layout.vw, height: layout.vh },
        );
        if (mapped) {
          return {
            frame: matched,
            frameKind: iframeInfo.isMiniAppPreview ? "miniapp-iframe" : "subframe",
            hostIframeSrc: iframeInfo.src,
            scaleY: sy * elSy,
            viewportCssH: probe.viewportCssH ?? Math.max(1, Math.round(mapped.height / Math.max(0.25, sy * elSy))),
            mode: probe.mode ?? "document",
            captureRect: mapped,
            clientWidth: mapped.width,
            clientHeight: mapped.height,
            scrollHeight: probe.scrollHeight ?? mapped.height,
            isInfiniteStream: Boolean(probe.isInfiniteStream),
            hasStickyHeader: Boolean(probe.hasStickyHeader),
          };
        }
      }
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.message === "aborted")) throw err;
      // Ignore isolated subframe probe failure and fall back to main frame
    }
  }

  const mainProbe = (await raceWithTimeoutAndAbort(
    mainFrame.executeJavaScript(`(${FRAME_PROBE_SCROLL_SCRIPT})(${JSON.stringify(retainCandidate)})`, true),
    signal,
    STEP_EXEC_TIMEOUT_MS,
    "probe-main-scroll",
  )) as {
    available: boolean;
    mode?: "document" | "element";
    rect?: DipRect;
    viewportCssH?: number;
    scaleY?: number;
    scrollHeight?: number;
    isInfiniteStream?: boolean;
    hasStickyHeader?: boolean;
  };
  if (mainProbe?.available && mainProbe.rect) {
    const mapped = clampDipRect(mainProbe.rect, { width: layout.vw, height: layout.vh });
    if (mapped) {
      const sy = mainProbe.scaleY ?? 1;
      return {
        frame: mainFrame,
        frameKind: "main",
        scaleY: sy,
        viewportCssH: mainProbe.viewportCssH ?? Math.max(1, Math.round(mapped.height / Math.max(0.25, sy))),
        mode: mainProbe.mode ?? "element",
        captureRect: mapped,
        clientWidth: mapped.width,
        clientHeight: mapped.height,
        scrollHeight: mainProbe.scrollHeight ?? mapped.height,
        isInfiniteStream: Boolean(mainProbe.isInfiniteStream),
        hasStickyHeader: Boolean(mainProbe.hasStickyHeader),
      };
    }
  }

  return null;
}

export async function probeWindowLongCapture(
  win: BrowserWindow | WindowAdapter,
  expectedOrigin: string | null,
): Promise<LongCaptureProbeResult> {
  try {
    const target = await resolveScrollTargetInWindow(win as WindowAdapter, expectedOrigin, false);
    if (!target) {
      return { available: false, reason: "not_scrollable" };
    }
    const cssClientH = Math.max(1, target.clientHeight / Math.max(0.25, target.scaleY));
    const estimatedPages = Math.min(
      MAX_LONG_CAPTURE_SCREENS,
      Math.max(1, Math.ceil(target.scrollHeight / cssClientH)),
    );
    return {
      available: true,
      frameKind: target.frameKind,
      mode: target.mode,
      clientWidth: target.clientWidth,
      clientHeight: target.clientHeight,
      scrollHeight: target.scrollHeight,
      estimatedPages,
      isInfiniteStream: target.isInfiniteStream,
      hasStickyHeader: target.hasStickyHeader,
    };
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : "probe_failed",
    };
  }
}

export async function captureWindowLongScreenshot(input: {
  win: BrowserWindow | WindowAdapter;
  expectedOrigin: string | null;
  captureId: string;
  maxScreens?: number;
  signal: AbortSignal;
  isGuardValid: () => boolean;
  onProgress?: (progress: LongCaptureProgressEvent) => void;
}): Promise<LongCaptureResult> {
  const { expectedOrigin, captureId, signal, isGuardValid, onProgress } = input;
  const win = input.win as WindowAdapter;
  const maxScreens = Math.max(1, Math.min(MAX_LONG_CAPTURE_SCREENS, Math.round(input.maxScreens ?? DEFAULT_LONG_CAPTURE_MAX_SCREENS)));

  if (signal.aborted) return { ok: false, code: "cancelled", error: "已停止长图截取" };
  if (!isGuardValid()) return { ok: false, code: "privacy_locked", error: "当前处于设备隐私锁保护状态，已拒绝截屏" };

  let target: ResolvedTarget | null = null;
  let startMainUrl = "";
  let startFrameUrl = "";
  let sessionAttempted = false;
  let radiusAttempted = false;
  let pendingResult: LongCaptureResult | null = null;

  const checkRuntimeIntegrity = (): { ok: true } | { ok: false; code: string; error: string } => {
    if (signal.aborted) return { ok: false, code: "cancelled", error: "已停止长图截取" };
    if (!isGuardValid()) return { ok: false, code: "privacy_locked", error: "截屏期间账号或隐私锁状态已变化，已丢弃截图" };
    if (win.isDestroyed() || win.webContents.isDestroyed() || !target || target.frame.isDestroyed()) {
      return { ok: false, code: "page_changed", error: "截屏期间页面已关闭或重置，已取消长图截取" };
    }
    if (win.webContents.getURL() !== startMainUrl || target.frame.url !== startFrameUrl) {
      return { ok: false, code: "page_changed", error: "截屏期间页面发生跳转，已安全终止并清理缓存" };
    }
    return { ok: true };
  };

  try {
    onProgress?.({ captureId, phase: "probing", currentSlice: 0, totalSlices: 1 });
    target = await resolveScrollTargetInWindow(win, expectedOrigin, true, signal);
    if (!target) {
      pendingResult = { ok: false, code: "not_scrollable", error: "当前页面暂无可展开的长内容，已保留当前屏截图" };
    } else {
      startMainUrl = win.webContents.getURL();
      startFrameUrl = target.frame.url;

      const preStartGuard = checkRuntimeIntegrity();
      if (!preStartGuard.ok) {
        pendingResult = preStartGuard;
      } else {
        if (target.frameKind !== "main" && target.hostIframeSrc) {
          radiusAttempted = true;
          await raceWithTimeoutAndAbort(
            win.webContents.mainFrame.executeJavaScript(
              `((src) => {
                for (const f of document.querySelectorAll('iframe')) {
                  if ((f.src || f.getAttribute('src') || '') === src) {
                    window.__arkmeSavedIframeRadius = [f, f.style.getPropertyValue('border-radius'), f.style.getPropertyPriority('border-radius')];
                    f.style.setProperty('border-radius', '0px', 'important');
                    return true;
                  }
                }
                return false;
              })(${JSON.stringify(target.hostIframeSrc)})`,
              true,
            ),
            signal,
            STEP_EXEC_TIMEOUT_MS,
            "clear-iframe-radius",
          ).catch(() => false);
        }

        sessionAttempted = true;
        const startRes = (await raceWithTimeoutAndAbort(
          target.frame.executeJavaScript(`(${START_CAPTURE_SESSION_SCRIPT})(${JSON.stringify(captureId)})`, true),
          signal,
          STEP_EXEC_TIMEOUT_MS,
          "start-capture-session",
        )) as { ok: boolean; busy?: boolean; initialScrollHeight?: number };
        if (!startRes?.ok) {
          pendingResult = {
            ok: false,
            code: startRes?.busy ? "capture_busy" : "not_scrollable",
            error: startRes?.busy ? "上一次截屏正在清理，请稍后重试" : "无法定位页面滚动容器",
          };
        } else {
          const initialScrollHeight = startRes.initialScrollHeight ?? target.scrollHeight;
          const viewportCssH = Math.max(1, target.viewportCssH);
          const maxAllowedCssHeight = Math.min(
            initialScrollHeight,
            viewportCssH * maxScreens,
            MAX_LONG_CAPTURE_CSS_HEIGHT,
          );
          const totalSlices = Math.max(1, Math.min(maxScreens, Math.ceil(maxAllowedCssHeight / Math.max(1, viewportCssH))));

          let effectiveMaxCss = maxAllowedCssHeight;
          let capturedEndCss = 0;
          let prevActualTop = -1;
          let infiniteGrew = target.isInfiniteStream;
          let truncatedReason: LongCaptureResult["truncatedReason"];
          if (initialScrollHeight > viewportCssH * maxScreens || initialScrollHeight > MAX_LONG_CAPTURE_CSS_HEIGHT) {
            truncatedReason = "height_cap";
          } else if (target.isInfiniteStream) {
            truncatedReason = "infinite_stream";
          }

          const slices: BgraSliceInput[] = [];
          let preScale = 1;
          let preScaledByBudget = false;
          let loopAbortResult: LongCaptureResult | null = null;

          for (let i = 0; i < maxScreens + 2; i++) {
            const guard = checkRuntimeIntegrity();
            if (!guard.ok) {
              loopAbortResult = guard;
              break;
            }

            const maxScrollableTop = Math.max(0, effectiveMaxCss - viewportCssH);
            const desiredTop = Math.min(capturedEndCss, maxScrollableTop);
            onProgress?.({
              captureId,
              phase: "capturing",
              currentSlice: Math.min(totalSlices, i + 1),
              totalSlices,
            });

            const stepRes = (await raceWithTimeoutAndAbort(
              target.frame.executeJavaScript(
                `(${SCROLL_STEP_SCRIPT})(${JSON.stringify(captureId)}, ${desiredTop}, ${i > 0})`,
                true,
              ),
              signal,
              STEP_EXEC_TIMEOUT_MS,
              "scroll-step",
            )) as { actualTop: number; scrollHeightNow: number } | null;

            const afterScrollGuard = checkRuntimeIntegrity();
            if (!afterScrollGuard.ok) {
              loopAbortResult = afterScrollGuard;
              break;
            }
            if (!stepRes) break;

            // Check both initial slice offset (F3) and forward scroll jumps (F7)
            if (i === 0 && stepRes.actualTop > 1) {
              truncatedReason = "scroll_discontinuity";
              loopAbortResult = {
                ok: false,
                code: "scroll_discontinuity",
                error: "页面滚动未回到顶部起点，未能生成完整长图，已保留当前屏",
              };
              break;
            }
            if (i > 0 && stepRes.actualTop > capturedEndCss + 1) {
              truncatedReason = "scroll_discontinuity";
              break;
            }

            if (stepRes.scrollHeightNow > initialScrollHeight + 240) {
              infiniteGrew = true;
              truncatedReason = "infinite_stream";
              effectiveMaxCss = Math.min(effectiveMaxCss, initialScrollHeight);
            }

            const rawImg = await raceWithTimeoutAndAbort(
              win.webContents.capturePage(target.captureRect),
              signal,
              STEP_EXEC_TIMEOUT_MS,
              "capture-page",
            );
            const postCapGuard = checkRuntimeIntegrity();
            if (!postCapGuard.ok) {
              loopAbortResult = postCapGuard;
              break;
            }

            const rawSize = rawImg.getSize();
            if (i === 0 && rawSize.width > 0 && rawSize.height > 0) {
              const expectedTotalNativePxH = Math.round((effectiveMaxCss / Math.max(1, viewportCssH)) * rawSize.height);
              const planned = computeStitchedOutputDimensions({
                nativePxWidth: rawSize.width,
                nativePxHeight: expectedTotalNativePxH,
              });
              preScale = planned.scale;
              preScaledByBudget = planned.constrainedByBudget;
            }

            const sliceImg =
              preScale < 0.999 && rawSize.width > 0 && rawSize.height > 0
                ? rawImg.resize({
                    width: Math.max(1, Math.round(rawSize.width * preScale)),
                    height: Math.max(1, Math.round(rawSize.height * preScale)),
                    quality: "good",
                  })
                : rawImg;

            const size = sliceImg.getSize();
            const bitmap = sliceImg.toBitmap();
            const winCheck = computeSliceCopyWindow({
              actualScrollTopCss: stepRes.actualTop,
              viewportCssHeight: viewportCssH,
              capturedEndCss,
              maxCaptureCssHeight: effectiveMaxCss,
              slicePxHeight: size.height,
            });
            if (!winCheck) break;

            slices.push({
              actualScrollTopCss: stepRes.actualTop,
              viewportCssHeight: viewportCssH,
              pxWidth: size.width,
              pxHeight: size.height,
              bitmap,
            });
            capturedEndCss = winCheck.nextCapturedEndCss;
            if (i > 0 && stepRes.actualTop <= prevActualTop) break;
            prevActualTop = stepRes.actualTop;

            if (capturedEndCss >= effectiveMaxCss - 1) break;
          }

          if (loopAbortResult) {
            pendingResult = loopAbortResult;
          } else if (slices.length === 0) {
            pendingResult = {
              ok: false,
              code: truncatedReason === "scroll_discontinuity" ? "scroll_discontinuity" : "capture_failed",
              error: "滚动容器位置变化异常，未能拼接完整长图，已保留当前屏",
            };
          } else {
            onProgress?.({ captureId, phase: "stitching", currentSlice: totalSlices, totalSlices });
            const stitched = stitchBgraSlices({ slices, maxCaptureCssHeight: effectiveMaxCss });
            slices.length = 0;
            if (!stitched) {
              pendingResult = { ok: false, code: "capture_failed", error: "长图拼接结果为空，请重试" };
            } else {
              onProgress?.({ captureId, phase: "encoding", currentSlice: totalSlices, totalSlices });
              const encoded = encodeStitchedPngWithBudget({
                bgra: stitched.bgra,
                width: stitched.width,
                height: stitched.height,
                preScaledByBudget,
              });
              const base64 = encoded.png.toString("base64");
              if (base64.length > MAX_STITCHED_BASE64_BYTES) {
                pendingResult = { ok: false, code: "too_large", error: "长图体积超出发送上限，请截取当前屏或缩短页面后重试" };
              } else {
                const truncated = Boolean(
                  truncatedReason || encoded.budgetScaled || stitched.capturedCssHeight < initialScrollHeight - 16,
                );
                if (!truncatedReason && encoded.budgetScaled) {
                  truncatedReason = "pixel_budget";
                }
                pendingResult = {
                  ok: true,
                  base64,
                  dataUrl: `data:image/png;base64,${base64}`,
                  width: encoded.width,
                  height: encoded.height,
                  slices: Math.max(1, Math.ceil(stitched.capturedCssHeight / Math.max(1, viewportCssH))),
                  totalCssHeight: initialScrollHeight,
                  capturedCssHeight: stitched.capturedCssHeight,
                  truncated,
                  ...(truncatedReason ? { truncatedReason } : {}),
                  isInfiniteStream: infiniteGrew,
                  hasStickyHeader: target.hasStickyHeader,
                  frameKind: target.frameKind,
                };
              }
            }
          }
        }
      }
    }
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.message === "aborted")) {
      pendingResult = { ok: false, code: "cancelled", error: "已停止长图截取" };
    } else if (
      win.isDestroyed() ||
      win.webContents.isDestroyed() ||
      (target && (target.frame.isDestroyed() || target.frame.url !== startFrameUrl || win.webContents.getURL() !== startMainUrl))
    ) {
      pendingResult = { ok: false, code: "page_changed", error: "截屏期间页面发生跳转或关闭，已安全取消" };
    } else {
      pendingResult = {
        ok: false,
        code: "capture_failed",
        error: error instanceof Error ? error.message : "长图截取失败",
      };
    }
  } finally {
    if (target && !target.frame.isDestroyed() && sessionAttempted) {
      await raceWithTimeoutAndAbort(
        target.frame.executeJavaScript(`(${RESTORE_CAPTURE_SESSION_SCRIPT})(${JSON.stringify(captureId)})`, true),
        undefined,
        CLEANUP_EXEC_TIMEOUT_MS,
        "restore-capture-session",
      ).catch(() => {});
    }
    if (radiusAttempted && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      await raceWithTimeoutAndAbort(
        win.webContents.mainFrame.executeJavaScript(
          `(() => {
            const saved = window.__arkmeSavedIframeRadius;
            if (saved && saved[0]) {
              if (saved[1]) saved[0].style.setProperty('border-radius', saved[1], saved[2] || '');
              else saved[0].style.removeProperty('border-radius');
            }
            delete window.__arkmeSavedIframeRadius;
          })()`,
          true,
        ),
        undefined,
        CLEANUP_EXEC_TIMEOUT_MS,
        "restore-iframe-radius",
      ).catch(() => {});
    }
  }

  // Final post-cleanup integrity re-verification before delivering any ok:true payload (F5)
  if (pendingResult?.ok && target) {
    const finalGuard = checkRuntimeIntegrity();
    if (!finalGuard.ok) {
      return finalGuard;
    }
  }
  return pendingResult ?? { ok: false, code: "capture_failed", error: "长图截取失败" };
}
