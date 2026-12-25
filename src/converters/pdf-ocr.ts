import type { PDFPageProxy, PageViewport } from "pdfjs-dist";
import type { Canvas } from "@napi-rs/canvas";
import { checkLimit, type ResourceLimits } from "../limits.js";
import type { OcrSession } from "../ocr.js";

// PDF.js reuses a strip of pixels as it paints images. The native canvas
// can defer drawing until after the strip changes, so snapshot each write.
export async function pdfCanvasFactory(limits: ResourceLimits) {
  const { createCanvas, ImageData } = await import("@napi-rs/canvas");
  return class {
    create(width: number, height: number) {
      checkLimit(limits, "maxImagePixels", width * height);
      const canvas = createCanvas(width, height);
      const context = canvas.getContext("2d");
      const put = context.putImageData.bind(context);
      context.putImageData = (image, x, y) => {
        put(new ImageData(image.data.slice(), image.width, image.height), x, y);
      };
      return { canvas, context };
    }

    reset({ canvas }: { canvas: Canvas }, width: number, height: number) {
      checkLimit(limits, "maxImagePixels", width * height);
      canvas.width = width;
      canvas.height = height;
    }

    destroy(target: { canvas: Canvas }) {
      Object.assign(target, { canvas: null, context: null });
    }
  };
}

interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

// PDF images paint a unit square in the current graphics transform. Keep the
// viewport transform so coordinates include page rotation, scaling and cropping.
async function imageRegions(page: PDFPageProxy, viewport: PageViewport): Promise<Region[]> {
  const { OPS, Util } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const { fnArray, argsArray } = await page.getOperatorList();
  const stack: number[][] = [];
  let matrix = viewport.transform;
  const regions: Region[] = [];
  for (let i = 0; i < fnArray.length; i++) {
    const op = fnArray[i], args = argsArray[i];
    if (op === OPS.save || op === OPS.paintFormXObjectBegin) {
      stack.push(matrix);
      if (op === OPS.paintFormXObjectBegin && args[0]) matrix = Util.transform(matrix, args[0]);
    } else if (op === OPS.restore || op === OPS.paintFormXObjectEnd) {
      matrix = stack.pop() ?? viewport.transform;
    } else if (op === OPS.transform) {
      matrix = Util.transform(matrix, args);
    } else if (op === OPS.paintImageXObject || op === OPS.paintInlineImageXObject) {
      const [a, b, c, d, e, f] = matrix;
      const x = Math.max(0, Math.floor(e + Math.min(a, 0) + Math.min(c, 0)));
      const y = Math.max(0, Math.floor(f + Math.min(b, 0) + Math.min(d, 0)));
      const right = Math.min(viewport.width, e + Math.max(a, 0) + Math.max(c, 0));
      const bottom = Math.min(viewport.height, f + Math.max(b, 0) + Math.max(d, 0));
      const width = Math.ceil(right - x), height = Math.ceil(bottom - y);
      if (width > 0 && height > 0) regions.push({ x, y, width, height });
    }
  }
  return regions.sort((a, b) => a.y - b.y || a.x - b.x);
}

export async function readPdfImages(page: PDFPageProxy, ocr: OcrSession, scanned: boolean) {
  const scale = ocr.dpi / 72;
  const viewport = page.getViewport({ scale });
  const width = Math.ceil(viewport.width), height = Math.ceil(viewport.height);
  const regions = scanned ? [{ x: 0, y: 0, width, height }] : await imageRegions(page, viewport);
  if (!regions.length) return [];
  ocr.checkCapacity(regions.length);

  checkLimit(ocr.limits, "maxImagePixels", width * height);
  const { createCanvas } = await import("@napi-rs/canvas");
  const canvas = createCanvas(width, height);
  await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport }).promise;
  const results: { top: number; text: string }[] = [];
  for (const region of regions) {
    const { x, y, width: w, height: h } = region;
    const crop = scanned ? canvas : createCanvas(w, h);
    if (!scanned) crop.getContext("2d").drawImage(canvas, x, y, w, h, 0, 0, w, h);
    const text = await ocr.recognize(crop.toBuffer("image/png"));
    if (text) results.push({ top: y / scale, text });
  }
  return results;
}
