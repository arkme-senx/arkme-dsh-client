// PARITY_SPEC: docs/feature-parity/desktop-image-preview-window.md
export const attachmentPreviewName = "arkme-attachment-preview";
export type AttachmentPreviewWindowKind = "image" | "video" | "document";
export type PreviewBounds = { x: number; y: number; width: number; height: number };

export interface AttachmentPreviewPopupHint {
  width?: number;
  height?: number;
  kind?: AttachmentPreviewWindowKind;
}

export interface AttachmentPreviewFitRequest {
  contentWidth: number;
  contentHeight: number;
  kind?: AttachmentPreviewWindowKind;
  force?: boolean;
  generation?: number;
}

const IMAGE_MIN_WIDTH = 320;
const IMAGE_MIN_HEIGHT = 260;
const LEGACY_MIN_WIDTH = 560;
const LEGACY_MIN_HEIGHT = 400;
const MAX_REQUEST_EDGE = 16384;

export function acceptsPreviewPopup(url: string, name: string, source: string, origin: string | null): boolean {
  try { return url === "about:blank" && name === attachmentPreviewName && origin !== null && new URL(source).origin === origin; }
  catch { return false; }
}

function isPreviewWindowKind(value: unknown): value is AttachmentPreviewWindowKind {
  return value === "image" || value === "video" || value === "document";
}

export function previewMinSize(kind: AttachmentPreviewWindowKind, area: PreviewBounds): { width: number; height: number } {
  if (kind === "image") {
    return {
      width: Math.min(IMAGE_MIN_WIDTH, area.width),
      height: Math.min(IMAGE_MIN_HEIGHT, area.height),
    };
  }
  return {
    width: Math.min(LEGACY_MIN_WIDTH, area.width),
    height: Math.min(LEGACY_MIN_HEIGHT, area.height),
  };
}

export function clampBoundsToArea(bounds: PreviewBounds, area: PreviewBounds, minWidth: number, minHeight: number): PreviewBounds {
  const width = Math.round(Math.min(area.width, Math.max(Math.min(minWidth, area.width), bounds.width)));
  const height = Math.round(Math.min(area.height, Math.max(Math.min(minHeight, area.height), bounds.height)));
  return {
    width,
    height,
    x: Math.round(Math.max(area.x, Math.min(bounds.x, area.x + area.width - width))),
    y: Math.round(Math.max(area.y, Math.min(bounds.y, area.y + area.height - height))),
  };
}

export function previewBounds(saved: PreviewBounds | undefined, area: PreviewBounds): PreviewBounds {
  const width = Math.min(area.width, Math.max(LEGACY_MIN_WIDTH, saved?.width ?? 800));
  const height = Math.min(area.height, Math.max(LEGACY_MIN_HEIGHT, saved?.height ?? 600));
  return {
    width,
    height,
    x: Math.round(Math.max(area.x, Math.min(saved?.x ?? area.x + (area.width - width) / 2, area.x + area.width - width))),
    y: Math.round(Math.max(area.y, Math.min(saved?.y ?? area.y + (area.height - height) / 2, area.y + area.height - height))),
  };
}

export function parsePreviewPopupFeatures(features: string | undefined): AttachmentPreviewPopupHint {
  if (typeof features !== "string" || features.trim() === "") return {};
  const hint: AttachmentPreviewPopupHint = {};
  for (const part of features.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const rawValue = part.slice(eq + 1).trim();
    if (key === "width" || key === "height") {
      const value = Number(rawValue);
      if (Number.isFinite(value) && value > 0 && value <= MAX_REQUEST_EDGE) {
        hint[key] = Math.round(value);
      }
    } else if (key === "arkmekind" && isPreviewWindowKind(rawValue)) {
      hint.kind = rawValue;
    }
  }
  return hint;
}

export function parsePreviewFitRequest(raw: unknown): AttachmentPreviewFitRequest | null {
  if (typeof raw !== "object" || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  const contentWidth = candidate.contentWidth;
  const contentHeight = candidate.contentHeight;
  if (typeof contentWidth !== "number" || !Number.isFinite(contentWidth) || contentWidth <= 0 || contentWidth > MAX_REQUEST_EDGE) return null;
  if (typeof contentHeight !== "number" || !Number.isFinite(contentHeight) || contentHeight <= 0 || contentHeight > MAX_REQUEST_EDGE) return null;
  const kind = candidate.kind;
  if (kind !== undefined && !isPreviewWindowKind(kind)) return null;
  const force = candidate.force;
  if (force !== undefined && typeof force !== "boolean") return null;
  const generation = candidate.generation;
  if (generation !== undefined && (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0)) return null;
  return {
    contentWidth: Math.round(contentWidth),
    contentHeight: Math.round(contentHeight),
    ...(kind === undefined ? {} : { kind }),
    ...(force === undefined ? {} : { force }),
    ...(generation === undefined ? {} : { generation }),
  };
}

function centerAround(anchor: PreviewBounds | undefined, area: PreviewBounds, width: number, height: number): { x: number; y: number } {
  const cx = anchor ? anchor.x + anchor.width / 2 : area.x + area.width / 2;
  const cy = anchor ? anchor.y + anchor.height / 2 : area.y + area.height / 2;
  return {
    x: Math.round(Math.max(area.x, Math.min(cx - width / 2, area.x + area.width - width))),
    y: Math.round(Math.max(area.y, Math.min(cy - height / 2, area.y + area.height - height))),
  };
}

export function resolveInitialPreviewBounds(options: {
  hint?: AttachmentPreviewPopupHint;
  savedByKind?: Partial<Record<AttachmentPreviewWindowKind, PreviewBounds>>;
  area: PreviewBounds;
  anchor?: PreviewBounds;
}): { bounds: PreviewBounds; kind: AttachmentPreviewWindowKind; minWidth: number; minHeight: number } {
  const { hint, savedByKind, area, anchor } = options;
  const kind: AttachmentPreviewWindowKind = hint?.kind ?? "document";
  const min = previewMinSize(kind, area);

  if (hint?.kind === "image" && hint.width !== undefined && hint.height !== undefined) {
    const maxW = Math.max(min.width, Math.min(area.width, Math.round(area.width * 0.92)));
    const maxH = Math.max(min.height, Math.min(area.height, Math.round(area.height * 0.92)));
    const width = Math.round(Math.min(maxW, Math.max(min.width, hint.width)));
    const height = Math.round(Math.min(maxH, Math.max(min.height, hint.height)));
    const pos = centerAround(anchor, area, width, height);
    return {
      bounds: { ...pos, width, height },
      kind,
      minWidth: min.width,
      minHeight: min.height,
    };
  }

  const saved = savedByKind?.[kind];
  if (kind === "image") {
    const defaultW = Math.min(area.width, Math.max(min.width, saved?.width ?? 640));
    const defaultH = Math.min(area.height, Math.max(min.height, saved?.height ?? 520));
    const pos = saved
      ? {
          x: Math.round(Math.max(area.x, Math.min(saved.x, area.x + area.width - defaultW))),
          y: Math.round(Math.max(area.y, Math.min(saved.y, area.y + area.height - defaultH))),
        }
      : centerAround(anchor, area, defaultW, defaultH);
    return {
      bounds: { ...pos, width: defaultW, height: defaultH },
      kind,
      minWidth: min.width,
      minHeight: min.height,
    };
  }

  return {
    bounds: previewBounds(saved, area),
    kind,
    minWidth: min.width,
    minHeight: min.height,
  };
}

export function resolveFitPreviewBounds(options: {
  request: AttachmentPreviewFitRequest;
  currentBounds: PreviewBounds;
  frameDelta: { width: number; height: number };
  area: PreviewBounds;
  savedForKind?: PreviewBounds;
}): { bounds: PreviewBounds; minWidth: number; minHeight: number } {
  const { request, currentBounds, frameDelta, area, savedForKind } = options;
  const kind: AttachmentPreviewWindowKind = request.kind ?? "image";
  const min = previewMinSize(kind, area);
  const frameW = Math.max(0, Math.min(120, Math.round(frameDelta.width)));
  const frameH = Math.max(0, Math.min(160, Math.round(frameDelta.height)));

  let targetWidth: number;
  let targetHeight: number;
  if (kind !== "image" && savedForKind !== undefined) {
    targetWidth = Math.min(area.width, Math.max(min.width, savedForKind.width));
    targetHeight = Math.min(area.height, Math.max(min.height, savedForKind.height));
  } else {
    const maxW = Math.max(min.width, Math.min(area.width, Math.round(area.width * 0.92)));
    const maxH = Math.max(min.height, Math.min(area.height, Math.round(area.height * 0.92)));
    targetWidth = Math.round(Math.min(maxW, Math.max(min.width, request.contentWidth + frameW)));
    targetHeight = Math.round(Math.min(maxH, Math.max(min.height, request.contentHeight + frameH)));
  }

  const pos = centerAround(currentBounds, area, targetWidth, targetHeight);
  return {
    bounds: { ...pos, width: targetWidth, height: targetHeight },
    minWidth: min.width,
    minHeight: min.height,
  };
}
