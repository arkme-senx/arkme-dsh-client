import { nativeImage } from "electron";

export interface DesktopImageProcessorPort {
  squareProfile(base64: string): { contentBase64: string; width: number; height: number };
  validate(base64: string, maxPixels: number): { valid: boolean; width?: number; height?: number };
  thumbnail(base64: string, maxSide: number, quality: number, maxBytes: number): {
    width: number;
    height: number;
    thumbnailBase64?: string;
  };
}

const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
const MAX_PROFILE_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_PROFILE_PIXELS = 40_000_000;

function decodeBase64Image(base64: string): Buffer {
  if (
    typeof base64 !== "string"
    || base64.length === 0
    || base64.length > Math.ceil(MAX_SOURCE_BYTES / 3) * 4
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)
  ) {
    throw new Error("INVALID_IMAGE_BASE64");
  }
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length === 0 || bytes.length > MAX_SOURCE_BYTES || bytes.toString("base64") !== base64) {
    throw new Error("INVALID_IMAGE_BASE64");
  }
  return bytes;
}

/**
 * Inspect PNG/JPEG/GIF/WebP pixel dimensions from binary headers BEFORE
 * passing bytes to Chromium's nativeImage decoder so pixel-bomb payloads
 * exceeding `maxPixels` are rejected without allocating a full bitmap.
 */
export function inspectImageHeaderDimensions(bytes: Buffer): {
  format: "png" | "jpeg" | "gif" | "webp";
  width: number;
  height: number;
} | undefined {
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    return width > 0 && height > 0 ? { format: "png", width, height } : undefined;
  }
  if (bytes.length >= 10 && bytes.subarray(0, 6).toString("ascii").startsWith("GIF8")) {
    const width = bytes.readUInt16LE(6);
    const height = bytes.readUInt16LE(8);
    return width > 0 && height > 0 ? { format: "gif", width, height } : undefined;
  }
  if (bytes.length >= 30 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
    const chunk = bytes.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X" && bytes.length >= 30) {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return width > 0 && height > 0 ? { format: "webp", width, height } : undefined;
    }
    if (chunk === "VP8 " && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = bytes.readUInt16LE(26) & 0x3fff;
      const height = bytes.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { format: "webp", width, height } : undefined;
    }
    if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { format: "webp", width, height } : undefined;
    }
    return undefined;
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) break;
      while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.length) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > bytes.length) break;
      const segmentLength = bytes.readUInt16BE(offset);
      if (segmentLength < 2 || offset + segmentLength > bytes.length) break;
      const isSof = (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segmentLength >= 7) {
        const height = bytes.readUInt16BE(offset + 3);
        const width = bytes.readUInt16BE(offset + 5);
        return width > 0 && height > 0 ? { format: "jpeg", width, height } : undefined;
      }
      offset += segmentLength;
    }
  }
  return undefined;
}

export function createElectronDesktopImageProcessor(): DesktopImageProcessorPort {
  return {
    squareProfile(base64: string) {
      const bytes = decodeBase64Image(base64);
      const header = inspectImageHeaderDimensions(bytes);
      if (header === undefined || header.width * header.height > MAX_PROFILE_PIXELS) {
        throw new Error("UNSUPPORTED_OR_OVERSIZED_IMAGE");
      }
      const image = nativeImage.createFromBuffer(bytes);
      if (image.isEmpty()) {
        throw new Error("IMAGE_DECODE_FAILED");
      }
      const { width, height } = image.getSize();
      if (width <= 0 || height <= 0 || width * height > MAX_PROFILE_PIXELS) {
        throw new Error("IMAGE_DIMENSIONS_INVALID");
      }
      const cropSide = Math.min(width, height);
      const cropX = Math.floor((width - cropSide) / 2);
      const cropY = Math.floor((height - cropSide) / 2);
      let processed = width === height
        ? image
        : image.crop({ x: cropX, y: cropY, width: cropSide, height: cropSide });
      const targetSide = Math.min(1024, cropSide);
      if (cropSide > targetSide) {
        processed = processed.resize({ width: targetSide, height: targetSide, quality: "better" });
      }
      const jpeg = processed.toJPEG(85);
      if (jpeg.length === 0 || jpeg.length > MAX_PROFILE_OUTPUT_BYTES) {
        throw new Error("IMAGE_OUTPUT_INVALID");
      }
      const finalSize = processed.getSize();
      if (finalSize.width !== finalSize.height) {
        throw new Error("IMAGE_NOT_SQUARE");
      }
      return {
        contentBase64: jpeg.toString("base64"),
        width: finalSize.width,
        height: finalSize.height
      };
    },

    validate(base64: string, maxPixels: number) {
      const bytes = decodeBase64Image(base64);
      const limit = Number.isSafeInteger(maxPixels) && maxPixels > 0 ? Math.min(maxPixels, 64_000_000) : 64_000_000;
      const header = inspectImageHeaderDimensions(bytes);
      if (header === undefined || header.width * header.height > limit) {
        return { valid: false };
      }
      const image = nativeImage.createFromBuffer(bytes);
      if (image.isEmpty()) {
        return { valid: false };
      }
      const { width, height } = image.getSize();
      if (width <= 0 || height <= 0 || width * height > limit) {
        return { valid: false };
      }
      return { valid: true, width, height };
    },

    thumbnail(base64: string, maxSide: number, quality: number, maxBytes: number) {
      const bytes = decodeBase64Image(base64);
      const header = inspectImageHeaderDimensions(bytes);
      if (header === undefined || header.width * header.height > MAX_PROFILE_PIXELS) {
        throw new Error("UNSUPPORTED_OR_OVERSIZED_IMAGE");
      }
      const image = nativeImage.createFromBuffer(bytes);
      if (image.isEmpty()) {
        throw new Error("IMAGE_DECODE_FAILED");
      }
      const { width, height } = image.getSize();
      if (width <= 0 || height <= 0 || width * height > MAX_PROFILE_PIXELS) {
        throw new Error("IMAGE_DIMENSIONS_INVALID");
      }
      const boundedMaxSide = Math.max(1, Math.min(1024, Math.trunc(maxSide)));
      const boundedQuality = Math.max(10, Math.min(95, Math.trunc(quality)));
      const boundedMaxBytes = Math.max(256, Math.min(MAX_PROFILE_OUTPUT_BYTES, Math.trunc(maxBytes)));
      const scale = Math.min(1, boundedMaxSide / Math.max(width, height));
      const resized = scale < 1
        ? image.resize({
          width: Math.max(1, Math.round(width * scale)),
          height: Math.max(1, Math.round(height * scale)),
          quality: "good"
        })
        : image;
      const jpeg = resized.toJPEG(boundedQuality);
      return {
        width,
        height,
        ...(jpeg.length > 0 && jpeg.length <= boundedMaxBytes
          ? { thumbnailBase64: jpeg.toString("base64") }
          : {})
      };
    }
  };
}
