import type { PDFPageProxy } from "pdfjs-dist";
import type { TextContent } from "pdfjs-dist/types/src/display/api.js";
import { checkLimit, limitsFor, type ResourceLimits } from "../limits.js";
import { withOcr, type OcrSession } from "../ocr.js";
import { readPdfImages, pdfCanvasFactory } from "./pdf-ocr.js";
import { markdownTable } from "./markdown-table.js";

interface TextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  fontName: string;
}

interface TextStyle {
  fontFamily: string;
  ascent: number;
  descent: number;
  vertical: boolean;
}

interface LinkAnnotation {
  url: string;
  rect: number[]; // [x0, y0, x1, y1] in PDF bottom-origin coords
}

import {
  DocumentConverter,
  type StreamInfo,
  type ConversionResult,
  type ConvertOptions,
} from "../base-converter.js";
import {
  detectTables,
  mergeMasterFormatNumbering,
  type PositionedWord,
} from "./table-detector.js";
import { convertHtmlString } from "./html-converter.js";

// Keep parenthesized area codes such as (415) out of ordered lists.
const ORDERED_MARKER = /^(?:\d+[.)]|[a-z][.)]|\((?:[a-z]|\d{1,2})\))\s/i;
const PDF_EXTENSIONS = new Set([".pdf"]);
const PDF_MIMETYPES = new Set(["application/pdf", "application/x-pdf"]);

export class PdfConverter extends DocumentConverter {
  accepts(_input: Buffer, info: StreamInfo): boolean {
    if (info.extension && PDF_EXTENSIONS.has(info.extension)) return true;
    if (info.mimetype && PDF_MIMETYPES.has(info.mimetype)) return true;
    return false;
  }

  async convert(
    input: Buffer,
    _info: StreamInfo,
    options?: ConvertOptions,
  ): Promise<ConversionResult> {
    const limits = limitsFor(options?.limits);
    checkLimit(limits, "maxInputBytes", input.length);
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = getDocument({
      data: new Uint8Array(input), useSystemFonts: true,
      maxImageSize: limits.maxImagePixels,
      CanvasFactory: options?.ocr ? await pdfCanvasFactory(limits) : undefined,
    });
    try {
      const doc = await task.promise;
      checkLimit(limits, "maxPdfPages", doc.numPages);
      return await withOcr(options, async (ocr) => {
        const chunks: string[] = [];
        let total = 0, output = 0;
        for (let i = 1; i <= doc.numPages; i++) {
          const page = await doc.getPage(i);
          try {
            let pageChars = 0;
            const count = (size: number) => {
              checkLimit(limits, "maxCharsPerPage", pageChars += size);
              checkLimit(limits, "maxTotalChars", total += size);
            };
            const chunk = await convertPage(page, limits, count, options, ocr);
            if (chunk) {
              output += chunk.length + (chunks.length ? 2 : 0);
              checkLimit(limits, "maxOutputChars", output);
              chunks.push(chunk);
            }
          } finally {
            page.cleanup();
          }
        }
        const markdown = mergeMasterFormatNumbering(chunks.join("\n\n"));
        return { markdown: markdown.replace(/\n{3,}/g, "\n\n").trim() };
      });
    } finally {
      await task.destroy();
    }
  }
}

async function convertPage(
  page: PDFPageProxy,
  limits: ResourceLimits,
  count: (size: number) => void,
  options?: ConvertOptions,
  ocr?: OcrSession,
): Promise<string> {
  const viewport = page.getViewport({ scale: 1 });
  const items: TextItem[] = [];
  const styles: Record<string, TextStyle> = {};
  const reader = page.streamTextContent().getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const content: TextContent = value;
      Object.assign(styles, content.styles);
      for (const item of content.items) {
        if (!("str" in item)) continue;
        count(item.str.length);
        if (!item.str.trim()) continue;
        const transform = [...item.transform];
        const [x, y] = viewport.convertToViewportPoint(transform[4], transform[5]);
        transform[4] = x;
        transform[5] = viewport.height - y;
        items.push({ ...item, transform });
      }
    }
  } catch (error) {
    // PDF.js requires an Error when cancelling its worker stream.
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }

  const links: LinkAnnotation[] = [];
  const fields: string[][] = [];
  for (const ann of await page.getAnnotations().catch(() => [])) {
    if (ann.subtype === "Link" && ann.url && ann.rect) {
      const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(ann.rect);
      links.push({ url: ann.url, rect: [Math.min(x1,x2), viewport.height - Math.max(y1,y2),
        Math.max(x1,x2), viewport.height - Math.min(y1,y2)] });
    }
    if (ann.subtype !== "Widget" || ann.password || ann.hidden || ann.pushButton) continue;
    const key = ann.alternativeText || ann.fieldName;
    if (!key || ann.fieldValue == null) continue;
    const value = Array.isArray(ann.fieldValue) ? ann.fieldValue.join(", ") : String(ann.fieldValue);
    count(key.length + value.length);
    fields.push([key, value]);
  }

  const images = ocr ? await readPdfImages(page, ocr, !items.length) : [];
  const parts: string[] = [];
  function emit(group: TextItem[]) {
    if (!group.length) return;
    const words: PositionedWord[] = group.map(({ transform, width, str }) => ({
      text: str.trim(), x0: transform[4], x1: transform[4] + width,
      top: viewport.height - transform[5],
    }));
    const table = detectTables(words, { pageWidth: viewport.width, limits });
    parts.push(table ?? convertHtmlString(
      buildPageHtml(group, styles, links, viewport.height), options,
    ).markdown);
  }

  if (!images.length) {
    emit(items);
  } else {
    items.sort((a, b) => b.transform[5] - a.transform[5]);
    let start = 0;
    for (const image of images) {
      count(image.text.length);
      let end = start;
      while (end < items.length && viewport.height - items[end].transform[5] < image.top) end++;
      emit(items.slice(start, end));
      parts.push(image.text);
      start = end;
    }
    emit(items.slice(start));
  }
  if (fields.length) parts.push(markdownTable([["Field", "Value"], ...fields], limits));
  return parts.join("\n\n");
}

interface EnrichedItem {
  str: string;
  x0: number;
  top: number;
  fontSize: number;
  bold: boolean;
  italic: boolean;
  linkUrl: string | null;
}

interface LineInfo {
  text: string;
  fontSize: number;
  bold: boolean;
  italic: boolean;
  indent: number;
  top: number;
  linkUrl: string | null;
  items: EnrichedItem[];
}

type LineType = "heading" | "bullet" | "ordered" | "paragraph";

interface ClassifiedLine {
  type: LineType;
  headingLevel?: number;
  text: string;
  bold: boolean;
  italic: boolean;
  linkUrl: string | null;
  items: EnrichedItem[];
}

function buildPageHtml(
  items: TextItem[],
  styles: Record<string, TextStyle>,
  annotations: LinkAnnotation[],
  viewportHeight: number,
): string {
  // Phase A — Enrich items
  const enriched: EnrichedItem[] = [];
  for (const item of items) {
    if (!("str" in item) || !item.str.trim()) continue;

    const tx = item.transform;
    let fontSize = Math.abs(tx[0]);
    if (fontSize === 0) fontSize = Math.abs(tx[3]);
    if (fontSize === 0) fontSize = 12;

    const style = item.fontName ? styles[item.fontName] : undefined;
    const fontFamily = style?.fontFamily ?? "";
    const bold = /Bold|Black|Heavy/i.test(fontFamily);
    const italic = /Italic|Oblique/i.test(fontFamily);

    const x0 = tx[4];
    const top = viewportHeight - tx[5];

    // Check if item center falls within any link annotation rect
    const cx = x0 + item.width / 2;
    const cy = tx[5]; // PDF bottom-origin Y for matching against annotation rect
    let linkUrl: string | null = null;
    for (const ann of annotations) {
      const [ax0, ay0, ax1, ay1] = ann.rect;
      if (cx >= ax0 && cx <= ax1 && cy >= ay0 && cy <= ay1) {
        linkUrl = ann.url;
        break;
      }
    }

    enriched.push({
      str: item.str,
      x0,
      top,
      fontSize,
      bold,
      italic,
      linkUrl,
    });
  }

  if (enriched.length === 0) return "";

  // Phase B — Group into lines (same Y-tolerance as existing code: 5px)
  const lines: LineInfo[] = [];
  let currentItems: EnrichedItem[] = [enriched[0]];

  for (let i = 1; i < enriched.length; i++) {
    const item = enriched[i];
    const prevItem = enriched[i - 1];
    if (Math.abs(item.top - prevItem.top) > 5) {
      lines.push(buildLine(currentItems));
      currentItems = [item];
    } else {
      currentItems.push(item);
    }
  }
  lines.push(buildLine(currentItems));

  // Phase C — Determine body font size (most common by character count)
  const fontSizeCounts = new Map<number, number>();
  for (const line of lines) {
    const rounded = Math.round(line.fontSize * 2) / 2; // round to nearest 0.5
    fontSizeCounts.set(
      rounded,
      (fontSizeCounts.get(rounded) ?? 0) + line.text.length,
    );
  }
  let bodySize = 12;
  let maxCount = 0;
  for (const [size, count] of fontSizeCounts) {
    if (count > maxCount) {
      maxCount = count;
      bodySize = size;
    }
  }

  // Phase D — Classify lines
  const classified: ClassifiedLine[] = [];
  for (const line of lines) {
    const roundedSize = Math.round(line.fontSize * 2) / 2;
    const ratio = roundedSize / bodySize;

    let type: LineType = "paragraph";
    let headingLevel: number | undefined;

    if (ratio >= 1.15 && line.text.length <= 120) {
      type = "heading";
      if (ratio >= 1.8) headingLevel = 1;
      else if (ratio >= 1.5) headingLevel = 2;
      else headingLevel = 3;
    } else if (/^[•●○▪■\-*→]\s/.test(line.text)) {
      type = "bullet";
    } else if (ORDERED_MARKER.test(line.text)) {
      type = "ordered";
    }

    classified.push({
      type,
      headingLevel,
      text: line.text,
      bold: line.bold,
      italic: line.italic,
      linkUrl: line.linkUrl,
      items: line.items,
    });
  }

  // Phase E — Build HTML
  const htmlParts: string[] = [];
  let i = 0;
  while (i < classified.length) {
    const line = classified[i];

    if (line.type === "heading") {
      const tag = `h${line.headingLevel}`;
      htmlParts.push(`<${tag}>${formatInlineHtml(line)}</${tag}>`);
      i++;
    } else if (line.type === "bullet") {
      htmlParts.push("<ul>");
      while (i < classified.length && classified[i].type === "bullet") {
        const bulletText = classified[i].text.replace(/^[•●○▪■\-*→]\s*/, "");
        htmlParts.push(
          `<li>${formatInlineHtmlFromText(bulletText, classified[i])}</li>`,
        );
        i++;
      }
      htmlParts.push("</ul>");
    } else if (line.type === "ordered") {
      htmlParts.push("<ol>");
      while (i < classified.length && classified[i].type === "ordered") {
        const olText = classified[i].text.replace(ORDERED_MARKER, "");
        htmlParts.push(
          `<li>${formatInlineHtmlFromText(olText, classified[i])}</li>`,
        );
        i++;
      }
      htmlParts.push("</ol>");
    } else {
      // Paragraph
      htmlParts.push(`<p>${formatInlineHtml(line)}</p>`);
      i++;
    }
  }

  return htmlParts.join("\n");
}

function buildLine(items: EnrichedItem[]): LineInfo {
  // Sort by x0 position
  items.sort((a, b) => a.x0 - b.x0);

  // Concatenate text
  let text = "";
  for (const item of items) {
    if (text && !text.endsWith(" ") && !item.str.startsWith(" ")) {
      text += " ";
    }
    text += item.str;
  }
  text = text.trim();

  // Dominant fontSize: weighted by string length
  let totalChars = 0;
  let weightedSize = 0;
  for (const item of items) {
    const len = item.str.trim().length;
    totalChars += len;
    weightedSize += item.fontSize * len;
  }
  const fontSize = totalChars > 0 ? weightedSize / totalChars : 12;

  // All bold / all italic
  const bold = items.every((it) => it.bold);
  const italic = items.every((it) => it.italic);

  // Link URL: use the first non-null link
  let linkUrl: string | null = null;
  for (const item of items) {
    if (item.linkUrl) {
      linkUrl = item.linkUrl;
      break;
    }
  }

  return {
    text,
    fontSize,
    bold,
    italic,
    indent: items[0].x0,
    top: items[0].top,
    linkUrl,
    items,
  };
}

function formatInlineHtml(line: ClassifiedLine): string {
  return formatInlineHtmlFromText(line.text, line);
}

function formatInlineHtmlFromText(
  text: string,
  line: { bold: boolean; italic: boolean; linkUrl: string | null },
): string {
  let html = escapeHtml(text);
  if (line.bold) html = `<strong>${html}</strong>`;
  if (line.italic) html = `<em>${html}</em>`;
  if (line.linkUrl) html = `<a href="${escapeHtml(line.linkUrl)}">${html}</a>`;
  return html;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
