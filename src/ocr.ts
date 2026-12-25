import { access } from "node:fs/promises";
import { join } from "node:path";
import { imageSize } from "image-size";
import type { Worker } from "tesseract.js";
import type { ConvertOptions, OcrOptions } from "./base-converter.js";
import { checkLimit, limitsFor, type ResourceLimits } from "./limits.js";
import { detectTables, type PositionedWord } from "./converters/table-detector.js";

export async function withOcr<T>(
  options: ConvertOptions | undefined,
  convert: (ocr?: OcrSession) => Promise<T>,
): Promise<T> {
  if (!options?.ocr) return convert();
  const ocr = new OcrSession(options.ocr === true ? {} : options.ocr, limitsFor(options.limits));
  try {
    return await convert(ocr);
  } finally {
    await ocr.close();
  }
}

/** One lazy, sequential worker per document, with no shared recognition state. */
export class OcrSession {
  private worker?: Worker;
  private count = 0;
  readonly dpi: number;

  constructor(private options: OcrOptions, readonly limits: ResourceLimits) {
    this.dpi = options.dpi ?? 200;
    if (!Number.isFinite(this.dpi) || this.dpi <= 0) throw new RangeError("Invalid OCR dpi");
  }

  private async start(): Promise<Worker> {
    const { createWorker } = await import("tesseract.js");
    const codes = (this.options.languages ?? "eng").split("+");
    if (codes.some((code) => !/^[a-zA-Z0-9_]+$/.test(code))) {
      throw new RangeError("Invalid Tesseract language code");
    }
    const dir = this.options.languagePath;
    if (dir) {
      await Promise.all(codes.map((code) => access(join(dir, code + ".traineddata"))));
    }
    return new Promise<Worker>((resolve, reject) => {
      createWorker(codes, undefined, {
        ...(dir ? { cacheMethod: "none", langPath: dir, gzip: false } : {}),
        errorHandler: reject,
      }).then(resolve, reject);
    });
  }

  checkCapacity(images: number) {
    checkLimit(this.limits, "maxOcrImages", this.count + images);
  }

  async recognize(input: Buffer): Promise<string> {
    checkLimit(this.limits, "maxImageBytes", input.length);
    this.checkCapacity(1);
    this.count++;
    const { width, height } = imageSize(input);
    checkLimit(this.limits, "maxImagePixels", width * height);
    this.worker ??= await this.start();
    const { data } = await this.worker.recognize(input, {}, { text: true, blocks: true });
    const words: PositionedWord[] = [];
    for (const block of data.blocks ?? []) {
      for (const paragraph of block.paragraphs) {
        for (const line of paragraph.lines) {
          for (const word of line.words) {
            const text = word.text.trim();
            if (!text) continue;
            const { x0, x1, y0 } = word.bbox;
            // Align words on the same OCR line even when glyph heights differ.
            words.push({ text, x0, x1, top: line.bbox?.y0 ?? y0 });
          }
        }
      }
    }
    const text = detectTables(words, { pageWidth: width, limits: this.limits }) ?? data.text.trim();
    checkLimit(this.limits, "maxOutputChars", text.length);
    return text;
  }

  async close() {
    await this.worker?.terminate();
  }
}
