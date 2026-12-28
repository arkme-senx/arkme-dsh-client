import { describe, it, expect } from "vitest";
import {
  previewBounds,
  acceptsPreviewPopup,
  parsePreviewPopupFeatures,
  parsePreviewFitRequest,
  resolveInitialPreviewBounds,
  resolveFitPreviewBounds,
  previewMinSize,
} from "../src/attachment-preview-window.js";

describe("attachment preview native policy", () => {
  it("only accepts the named blank popup from the active harness", () => {
    expect(acceptsPreviewPopup("about:blank", "arkme-attachment-preview", "http://localhost:3000/chat", "http://localhost:3000")).toBe(true);
    for (const [url, name, source] of [
      ["https://example.com", "arkme-attachment-preview", "http://localhost:3000"],
      ["about:blank", "other", "http://localhost:3000"],
      ["about:blank", "arkme-attachment-preview", "http://localhost:4000"],
    ]) {
      expect(acceptsPreviewPopup(url!, name!, source!, "http://localhost:3000")).toBe(false);
    }
  });

  it("returns an entirely visible window after a display is disconnected", () => {
    expect(previewBounds({ x: 2100, y: 200, width: 900, height: 700 }, { x: 0, y: 24, width: 800, height: 576 })).toEqual({ x: 0, y: 24, width: 800, height: 576 });
    expect(previewBounds(undefined, { x: -1920, y: 0, width: 1920, height: 1080 })).toEqual({ x: -1360, y: 240, width: 800, height: 600 });
  });

  it("parses safe popup features and ignores invalid or unknown fields", () => {
    expect(parsePreviewPopupFeatures("width=360,height=740,arkmeKind=image")).toEqual({ width: 360, height: 740, kind: "image" });
    expect(parsePreviewPopupFeatures("width=800,height=600")).toEqual({ width: 800, height: 600 });
    expect(parsePreviewPopupFeatures("width=-10,height=999999,arkmeKind=arbitrary")).toEqual({});
    expect(parsePreviewPopupFeatures(undefined)).toEqual({});
  });

  it("tightly wraps narrow portrait images without enforcing legacy 560px width", () => {
    const area = { x: 0, y: 25, width: 1440, height: 875 };
    const anchor = { x: 100, y: 60, width: 1100, height: 760 };
    const resolved = resolveInitialPreviewBounds({
      hint: { width: 340, height: 720, kind: "image" },
      savedByKind: { document: { x: 200, y: 100, width: 900, height: 700 } },
      area,
      anchor,
    });
    expect(resolved.kind).toBe("image");
    expect(resolved.minWidth).toBe(320);
    expect(resolved.minHeight).toBe(260);
    expect(resolved.bounds.width).toBe(340);
    expect(resolved.bounds.height).toBe(720);
    expect(resolved.bounds.x).toBeGreaterThanOrEqual(area.x);
    expect(resolved.bounds.y).toBeGreaterThanOrEqual(area.y);
    expect(resolved.bounds.x + resolved.bounds.width).toBeLessThanOrEqual(area.x + area.width);
    expect(resolved.bounds.y + resolved.bounds.height).toBeLessThanOrEqual(area.y + area.height);
  });

  it("preserves legacy 800x600 and saved document bounds when popup kind is omitted or document", () => {
    const area = { x: 0, y: 25, width: 1440, height: 875 };
    const legacy = resolveInitialPreviewBounds({
      hint: parsePreviewPopupFeatures("width=800,height=600"),
      savedByKind: { document: { x: 200, y: 100, width: 700, height: 500 }, image: { x: 400, y: 120, width: 340, height: 700 } },
      area,
    });
    expect(legacy.kind).toBe("document");
    expect(legacy.minWidth).toBe(560);
    expect(legacy.minHeight).toBe(400);
    expect(legacy.bounds).toEqual({ x: 200, y: 100, width: 700, height: 500 });
  });

  it("validates fit IPC requests and rejects NaN, non-positive, oversized, or unknown kind payloads", () => {
    expect(parsePreviewFitRequest({ contentWidth: 340, contentHeight: 680, kind: "image", generation: 2 })).toEqual({
      contentWidth: 340,
      contentHeight: 680,
      kind: "image",
      generation: 2,
    });
    for (const invalid of [
      null,
      undefined,
      "fit",
      { contentWidth: Number.NaN, contentHeight: 400 },
      { contentWidth: 0, contentHeight: 400 },
      { contentWidth: -100, contentHeight: 400 },
      { contentWidth: 20000, contentHeight: 400 },
      { contentWidth: 400, contentHeight: 400, kind: "shell" },
      { contentWidth: 400, contentHeight: 400, generation: -1 },
      { contentWidth: 400, contentHeight: 400, force: "yes" },
    ]) {
      expect(parsePreviewFitRequest(invalid)).toBeNull();
    }
  });

  it("computes fit bounds around current window center and restores document reading size after narrow image", () => {
    const area = { x: 0, y: 25, width: 1440, height: 875 };
    const narrowImage = resolveFitPreviewBounds({
      request: { contentWidth: 300, contentHeight: 660, kind: "image" },
      currentBounds: { x: 320, y: 120, width: 800, height: 600 },
      frameDelta: { width: 0, height: 28 },
      area,
    });
    expect(narrowImage.minWidth).toBe(320);
    expect(narrowImage.bounds.width).toBe(320);
    expect(narrowImage.bounds.height).toBe(688);
    expect(narrowImage.bounds.x).toBeGreaterThanOrEqual(area.x);
    expect(narrowImage.bounds.y + narrowImage.bounds.height).toBeLessThanOrEqual(area.y + area.height);

    const backToDoc = resolveFitPreviewBounds({
      request: { contentWidth: 800, contentHeight: 600, kind: "document" },
      currentBounds: narrowImage.bounds,
      frameDelta: { width: 0, height: 28 },
      area,
      savedForKind: { x: 120, y: 80, width: 700, height: 500 },
    });
    expect(backToDoc.minWidth).toBe(560);
    expect(backToDoc.minHeight).toBe(400);
    expect(backToDoc.bounds.width).toBe(700);
    expect(backToDoc.bounds.height).toBe(500);
    expect(previewMinSize("image", { x: 0, y: 0, width: 280, height: 220 })).toEqual({ width: 280, height: 220 });
  });
});
