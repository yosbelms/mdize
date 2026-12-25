import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, it, expect, vi } from "vitest";
import { ImageConverter } from "../../src/converters/image-converter.js";

const createWorker = vi.hoisted(() => vi.fn());
vi.mock("tesseract.js", () => ({ createWorker }));

const TEST_FILES = join(import.meta.dirname, "../test-files");

describe("ImageConverter", () => {
  const converter = new ImageConverter();
  beforeEach(() => { createWorker.mockReset(); });

  describe("accepts", () => {
    it("accepts .jpg", () => {
      expect(converter.accepts(Buffer.from(""), { extension: ".jpg" })).toBe(true);
    });

    it("accepts .jpeg", () => {
      expect(converter.accepts(Buffer.from(""), { extension: ".jpeg" })).toBe(true);
    });

    it("accepts .png", () => {
      expect(converter.accepts(Buffer.from(""), { extension: ".png" })).toBe(true);
    });

    it("accepts image/jpeg", () => {
      expect(
        converter.accepts(Buffer.from(""), { mimetype: "image/jpeg" }),
      ).toBe(true);
    });

    it("rejects .pdf", () => {
      expect(converter.accepts(Buffer.from(""), { extension: ".pdf" })).toBe(false);
    });
  });

  describe("convert", () => {
    it("extracts metadata from JPEG", async () => {
      const buf = await readFile(join(TEST_FILES, "test.jpg"));
      const result = await converter.convert(buf, { extension: ".jpg" });
      expect(result.markdown).toContain("**Date Created:** 2024-03-14 22:10:00");
    });

    it("returns empty markdown for minimal image without EXIF", async () => {
      // Create a minimal 1x1 PNG
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIABQABNjN9GQAAAAlwSFlzAAAWJQAAFiUBSVIk8AAAAAxJREFUCNdjYAAAAAIAAeIhvDMAAAAASUVORK5CYII=",
        "base64",
      );
      const result = await converter.convert(png, { extension: ".png" });
      expect(result.markdown).toBe("");
    });

    it("reads the TIFF payload inside a PNG eXIf chunk", async () => {
      const jpg = await readFile(join(TEST_FILES, "test.jpg"));
      const start = jpg.indexOf("Exif\0\0");
      const tiff = jpg.subarray(start + 6, start + jpg.readUInt16BE(start - 2) - 2);
      const length = Buffer.alloc(4);
      length.writeUInt32BE(tiff.length);
      const png = Buffer.concat([
        Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), length, Buffer.from("eXIf"),
        tiff, Buffer.alloc(4),
      ]);
      const { markdown } = await converter.convert(png, { extension: ".png" });
      expect(markdown).toContain("**Date Created:** 2024-03-14 22:10:00");
    });

    it("does not run OCR by default", async () => {
      const buf = await readFile(join(TEST_FILES, "test.jpg"));
      const result = await converter.convert(buf, { extension: ".jpg" });
      expect(createWorker).not.toHaveBeenCalled();
      expect(result.markdown).not.toContain("## Extracted Text");
    });

    it("uses OCR text when no layout information is available", async () => {
      const recognize = vi.fn().mockResolvedValue({ data: { text: "Invoice 42\n", blocks: null } });
      const terminate = vi.fn();
      createWorker.mockResolvedValueOnce({ recognize, terminate });
      const buf = await readFile(join(TEST_FILES, "test.jpg"));
      const { markdown } = await converter.convert(buf, {}, { ocr: true });
      expect(recognize).toHaveBeenCalledWith(buf, {}, { text: true, blocks: true });
      expect(markdown).toContain("## Extracted Text\n\nInvoice 42");
      expect(terminate).toHaveBeenCalledOnce();
    });

    it("uses Tesseract 7 nested word boxes to detect columns", async () => {
      const lines = [["Item", "Count", "Price"], ["Pen", "3", "$6"]].map((row, y) => ({
        words: row.map((text, x) => ({
          text, bbox: { x0: x * 100, x1: x * 100 + 30, y0: y * 30, y1: y * 30 + 15 },
        })),
      }));
      const data = { text: "plain", blocks: [{ paragraphs: [{ lines }] }] };
      createWorker.mockResolvedValueOnce({
        recognize: vi.fn().mockResolvedValue({ data }),
        terminate: vi.fn(),
      });
      const { markdown } = await converter.convert(await readFile(join(TEST_FILES, "test.jpg")), {}, { ocr: true });
      expect(markdown).toContain("| Item | Count | Price |\n| --- | --- | --- |\n| Pen | 3 | $6 |");
    });

    it("reports recognition errors and terminates the worker", async () => {
      const terminate = vi.fn();
      createWorker.mockResolvedValueOnce({
        recognize: vi.fn().mockRejectedValue(new Error("Recognition failed")),
        terminate,
      });
      await expect(converter.convert(await readFile(join(TEST_FILES, "test.jpg")), {}, { ocr: true }))
        .rejects.toThrow("Recognition failed");
      expect(terminate).toHaveBeenCalledOnce();
    });
  });
});
