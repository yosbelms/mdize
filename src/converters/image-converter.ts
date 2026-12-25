import ExifReader from "exif-reader";
import {
  DocumentConverter,
  type StreamInfo,
  type ConversionResult,
  type ConvertOptions,
} from "../base-converter.js";
import { withOcr } from "../ocr.js";
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png"]);
const IMAGE_MIMETYPES = new Set(["image/jpeg", "image/png"]);

export class ImageConverter extends DocumentConverter {
  accepts(_input: Buffer, info: StreamInfo): boolean {
    if (info.extension && IMAGE_EXTENSIONS.has(info.extension)) return true;
    if (info.mimetype && IMAGE_MIMETYPES.has(info.mimetype)) return true;
    return false;
  }

  async convert(
    input: Buffer,
    _info: StreamInfo,
    options?: ConvertOptions,
  ): Promise<ConversionResult> {
    const parts: string[] = [];

    // Extract EXIF metadata
    const metadata = extractExifMetadata(input);
    if (metadata.length > 0) {
      parts.push("## Image Metadata\n");
      for (const [key, value] of metadata) {
        parts.push(`- **${key}:** ${value}`);
      }
    }

    // OCR + structure detection (opt-in)
    if (options?.ocr) {
      const ocrResult = await withOcr(options, async (ocr) => ocr?.recognize(input));
      if (ocrResult) {
        parts.push("");
        parts.push("## Extracted Text\n");
        parts.push(ocrResult);
      }
    }

    return { markdown: parts.join("\n").trim() };
  }
}

/** exif-reader expects the APP1 payload (JPEG) or the TIFF data in eXIf (PNG). */
function findExif(input: Buffer): Buffer | undefined {
  if (input[0] === 0xff && input[1] === 0xd8) {
    let offset = 2;
    while (input[offset] === 0xff) {
      while (input[offset] === 0xff) offset++;
      const marker = input[offset++];
      if (marker === 0xda || marker === 0xd9 || offset + 2 > input.length) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const length = input.readUInt16BE(offset);
      if (length < 2 || offset + length > input.length) break;
      if (marker === 0xe1) {
        const segment = input.subarray(offset + 2, offset + length);
        if (segment.toString("latin1", 0, 6) === "Exif\0\0") return segment;
      }
      offset += length;
    }
  } else if (input.toString("latin1", 0, 8) === "\x89PNG\r\n\x1a\n") {
    for (let offset = 8; offset + 12 <= input.length; ) {
      const length = input.readUInt32BE(offset);
      if (offset + length + 12 > input.length) break;
      const type = input.toString("latin1", offset + 4, offset + 8);
      if (type === "IEND") break;
      if (type === "eXIf") return input.subarray(offset + 8, offset + 8 + length);
      offset += length + 12;
    }
  }
}

function extractExifMetadata(input: Buffer): [string, string][] {
  const payload = findExif(input);
  if (!payload) return [];

  let tags: ExifReader.Exif;
  try {
    tags = ExifReader(payload);
  } catch {
    // Damaged optional metadata should not prevent OCR.
    return [];
  }

  const { Image: image, Photo: photo, GPSInfo: gps } = tags;
  const entries: [string, string][] = [];
  const width = photo?.PixelXDimension ?? image?.ImageWidth;
  const height = photo?.PixelYDimension ?? image?.ImageLength;
  if (width && height) entries.push(["Image Size", width + "x" + height]);

  function add(label: string, value: unknown) {
    if (value == null) return;
    // Windows XP tags are UTF-16LE byte arrays.
    const text = Array.isArray(value)
      ? Buffer.from(value).toString("utf16le").replace(/\0+$/, "")
      : String(value);
    if (text.trim()) entries.push([label, text.trim()]);
  }

  add("Title", image?.XPTitle);
  add("Description", image?.ImageDescription || image?.XPComment);
  add("Keywords", image?.XPKeywords);
  add("Artist", image?.Artist || image?.XPAuthor);
  const date = photo?.DateTimeOriginal ?? photo?.DateTimeDigitized ?? image?.DateTime;
  if (date instanceof Date && Number.isFinite(date.getTime())) {
    add("Date Created", date.toISOString().slice(0, 19).replace("T", " "));
  }
  if (Array.isArray(gps?.GPSLatitude) && Array.isArray(gps.GPSLongitude)) {
    const lat = gps.GPSLatitude.join(" ") + (gps.GPSLatitudeRef ?? "");
    const lon = gps.GPSLongitude.join(" ") + (gps.GPSLongitudeRef ?? "");
    add("GPS Position", lat + ", " + lon);
  }
  return entries;
}
