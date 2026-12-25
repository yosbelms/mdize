import type JSZip from "jszip";
import { officeArchive } from "../office-archive.js";
import { withOcr, type OcrSession } from "../ocr.js";
import { checkLimit, limitsFor, type ResourceLimits } from "../limits.js";
import { XMLParser } from "fast-xml-parser";
import {
  DocumentConverter,
  type StreamInfo,
  type ConversionResult,
  type ConvertOptions,
} from "../base-converter.js";
import { markdownTable } from "./markdown-table.js";

const PPTX_EXTENSIONS = new Set([".pptx"]);
const PPTX_MIMETYPES = new Set([
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  // Spaces at either edge of a run and leading zeros are significant.
  trimValues: false,
  parseTagValue: false,
  // Keep fields and line breaks in sequence with the surrounding text runs.
  updateTag(name, _path, attrs) {
    if (name.endsWith(":svgBlip")) return "asvg:svgBlip";
    if (name === "a:br") {
      attrs["@_lineBreak"] = "1";
      return "a:r";
    }
    return name === "a:fld" ? "a:r" : name;
  },
});

export class PptxConverter extends DocumentConverter {
  accepts(_input: Buffer, info: StreamInfo): boolean {
    if (info.extension && PPTX_EXTENSIONS.has(info.extension)) return true;
    if (info.mimetype && PPTX_MIMETYPES.has(info.mimetype)) return true;
    return false;
  }

  async convert(
    input: Buffer,
    _info: StreamInfo,
    options?: ConvertOptions,
  ): Promise<ConversionResult> {
    const zip = await officeArchive(input, limitsFor(options?.limits));
    return withOcr(options, (ocr) => this.convertSlides(zip, options, ocr));
  }

  private async convertSlides(zip: JSZip, options?: ConvertOptions, ocr?: OcrSession) {

    // Get slide order from presentation.xml
    const presXml = await zip.file("ppt/presentation.xml")?.async("string");
    if (!presXml) throw new Error("Invalid PPTX: missing presentation.xml");

    const pres = xmlParser.parse(presXml);
    const slideIds = getSlideIds(pres);

    // Get slide relationships to map rId -> slide file
    const presRelsXml = await zip
      .file("ppt/_rels/presentation.xml.rels")
      ?.async("string");
    if (!presRelsXml) throw new Error("Invalid PPTX: missing presentation.xml.rels");

    const presRels = xmlParser.parse(presRelsXml);
    const rIdToFile = buildRelMap(presRels);

    const parts: string[] = [];

    for (const rId of slideIds) {
      const slideFile = rIdToFile[rId];
      if (!slideFile) continue;

      const slidePath = resolveRelPath("ppt/presentation.xml", slideFile);
      const slideXml = await zip.file(slidePath)?.async("string");
      if (!slideXml) continue;

      const slide = xmlParser.parse(slideXml);

      // Get slide-level relationships (for images, charts)
      const slideRelsPath = slidePath.replace(
        /([^/]+)$/,
        "_rels/$1.rels",
      );
      const slideRelsXml = await zip.file(slideRelsPath)?.async("string");
      const slideRelMap = slideRelsXml
        ? buildRelMap(xmlParser.parse(slideRelsXml))
        : {};

      const slideMarkdown = await processSlide(
        slide,
        slideRelMap,
        zip,
        slidePath,
        options,
        ocr,
      );
      if (slideMarkdown.trim()) {
        parts.push(slideMarkdown.trim());
      }

      // Process slide notes
      const noteRId = Object.entries(slideRelMap).find(([, v]) =>
        v.includes("notesSlide"),
      );
      if (noteRId) {
        const notePath = resolveRelPath(slidePath, noteRId[1]);
        const noteXml = await zip.file(notePath)?.async("string");
        if (noteXml) {
          const noteText = extractAllText(xmlParser.parse(noteXml));
          if (noteText.trim()) {
            parts.push(`### Notes:\n${noteText.trim()}`);
          }
        }
      }
    }

    return { markdown: parts.join("\n\n").trim() };
  }
}

function getSlideIds(pres: any): string[] {
  const sldIdLst =
    pres?.["p:presentation"]?.["p:sldIdLst"]?.["p:sldId"];
  if (!sldIdLst) return [];
  const arr = Array.isArray(sldIdLst) ? sldIdLst : [sldIdLst];
  return arr.map((s: any) => s["@_r:id"]).filter(Boolean);
}

function buildRelMap(rels: any): Record<string, string> {
  const map: Record<string, string> = {};
  const relsList =
    rels?.["Relationships"]?.["Relationship"];
  if (!relsList) return map;
  const arr = Array.isArray(relsList) ? relsList : [relsList];
  for (const r of arr) {
    if (r["@_Id"] && r["@_Target"]) {
      map[r["@_Id"]] = r["@_Target"];
    }
  }
  return map;
}

function resolveRelPath(basePath: string, relTarget: string): string {
  if (relTarget.startsWith("/")) return relTarget.slice(1);
  const dir = basePath.substring(0, basePath.lastIndexOf("/"));
  // Handle relative paths like "../notesSlides/notesSlide1.xml"
  const parts = `${dir}/${relTarget}`.split("/");
  const resolved: string[] = [];
  for (const p of parts) {
    if (p === "..") resolved.pop();
    else if (p !== ".") resolved.push(p);
  }
  return resolved.join("/");
}

async function processSlide(
  slide: any,
  relMap: Record<string, string>,
  zip: JSZip,
  slidePath: string,
  options?: ConvertOptions,
  ocr?: OcrSession,
): Promise<string> {
  const spTree =
    slide?.["p:sld"]?.["p:cSld"]?.["p:spTree"];
  if (!spTree) return "";

  const shapes = collectShapes(spTree, options?.limits);

  // Sort by position: top-to-bottom, then left-to-right
  shapes.sort((a, b) => {
    const dy = (a.y ?? 0) - (b.y ?? 0);
    if (Math.abs(dy) > 50000) return dy; // ~0.5 inch threshold
    return (a.x ?? 0) - (b.x ?? 0);
  });

  const parts: string[] = [];

  for (const shape of shapes) {
    if (shape.type === "title") {
      parts.push(`# ${shape.text}`);
    } else if (shape.type === "text") {
      parts.push(shape.text);
    } else if (shape.type === "table") {
      parts.push(shape.text);
    } else if (shape.type === "image") {
      const imgRef = shape.relId ? relMap[shape.relId] : undefined;
      const alt = shape.text || "";
      if (imgRef && !imgRef.startsWith("http")) {
        const imgPath = resolveRelPath(slidePath, imgRef);
        const imgFile = zip.file(imgPath);
        if (imgFile && options?.keepDataUris) {
          const imgData = await imgFile.async("base64");
          const ext = imgRef.split(".").pop() ?? "png";
          const mime = ext === "svg" ? "image/svg+xml" : ext === "jpg" || ext === "jpeg" ? "image/jpeg" : `image/${ext}`;
          parts.push(`![${alt}](data:${mime};base64,${imgData})`);
        } else {
          const filename = imgRef.split("/").pop() ?? imgRef;
          parts.push(`![${alt}](${filename})`);
        }
        if (ocr && imgFile && /\.(?:png|jpe?g)$/i.test(imgPath)) {
          const text = await ocr.recognize(await imgFile.async("nodebuffer"));
          if (text) parts.push(text);
        }
      } else if (imgRef) {
        parts.push(`![${alt}](${imgRef})`);
      }
    } else if (shape.type === "chart") {
      const target = shape.relId && relMap[shape.relId];
      if (!target) continue;
      const path = resolveRelPath(slidePath, target);
      const xml = await zip.file(path)?.async("string");
      if (xml) parts.push(convertChart(xmlParser.parse(xml), options?.limits));
    }
  }

  return parts.join("\n\n");
}

interface ShapeInfo {
  type: "title" | "text" | "table" | "image" | "chart";
  text: string;
  x?: number;
  y?: number;
  relId?: string;
}

function collectShapes(spTree: any, limits?: Partial<ResourceLimits>): ShapeInfo[] {
  const shapes: ShapeInfo[] = [];

  // Regular shapes (p:sp)
  const spList = asArray(spTree["p:sp"]);
  for (const sp of spList) {
    const pos = getPosition(sp);
    const isTitle = isPlaceholderTitle(sp);
    const text = extractShapeText(sp);
    if (text.trim()) {
      shapes.push({
        type: isTitle ? "title" : "text",
        text: text.trim(),
        ...pos,
      });
    }
  }

  // Pictures (p:pic)
  const picList = asArray(spTree["p:pic"]);
  for (const pic of picList) {
    const pos = getPosition(pic);
    const alt = pic?.["p:nvPicPr"]?.["p:cNvPr"]?.["@_descr"] ??
      pic?.["p:nvPicPr"]?.["p:cNvPr"]?.["@_name"] ?? "";
    const blip = pic?.["p:blipFill"]?.["a:blip"];
    const svg = asArray(blip?.["a:extLst"]?.["a:ext"])
      .find((ext) => ext["asvg:svgBlip"])?.["asvg:svgBlip"];
    const relId = blip?.["@_r:embed"] ?? svg?.["@_r:embed"];
    shapes.push({
      type: "image",
      text: alt,
      relId,
      ...pos,
    });
  }

  // Tables / Charts (p:graphicFrame)
  const gfList = asArray(spTree["p:graphicFrame"]);
  for (const gf of gfList) {
    const pos = getPosition(gf);
    const table = gf?.["a:graphic"]?.["a:graphicData"]?.["a:tbl"];
    if (table) {
      shapes.push({
        type: "table",
        text: convertPptxTable(table, limits),
        ...pos,
      });
      continue;
    }

    // Chart reference
    const chartRef =
      gf?.["a:graphic"]?.["a:graphicData"]?.["c:chart"]?.[
        "@_r:id"
      ];
    if (chartRef) {
      shapes.push({
        type: "chart",
        text: "",
        relId: chartRef,
        ...pos,
      });
    }
  }

  // Group shapes (p:grpSp) — recurse
  const grpList = asArray(spTree["p:grpSp"]);
  for (const grp of grpList) {
    shapes.push(...collectShapes(grp, limits));
  }

  return shapes;
}

function getPosition(shape: any): { x?: number; y?: number } {
  const off =
    shape?.["p:spPr"]?.["a:xfrm"]?.["a:off"] ??
    shape?.["p:grpSpPr"]?.["a:xfrm"]?.["a:off"] ??
    shape?.["p:xfrm"]?.["a:off"];
  if (!off) return {};
  return {
    x: Number(off["@_x"]) || 0,
    y: Number(off["@_y"]) || 0,
  };
}

function isPlaceholderTitle(sp: any): boolean {
  const ph =
    sp?.["p:nvSpPr"]?.["p:nvPr"]?.["p:ph"];
  if (!ph) return false;
  const type = ph["@_type"] ?? "";
  return type === "title" || type === "ctrTitle";
}

function extractShapeText(sp: any): string {
  const txBody = sp?.["p:txBody"];
  if (!txBody) return "";
  return extractParagraphs(txBody);
}

function extractParagraphs(txBody: any): string {
  return asArray(txBody?.["a:p"]).map((paragraph) =>
    asArray(paragraph["a:r"]).map((run) =>
      run["@_lineBreak"] ? "\n" : textValue(run["a:t"]),
    ).join(""),
  ).join("\n");
}

function textValue(value: any): string {
  if (typeof value === "object") return String(value?.["#text"] ?? "");
  return String(value ?? "");
}

function convertPptxTable(tbl: any, limits?: Partial<ResourceLimits>): string {
  return markdownTable(asArray(tbl["a:tr"]).map((row) =>
    asArray(row["a:tc"]).map((cell) => extractParagraphs(cell["a:txBody"])),
  ), limits);
}

// Cached points may be sparse or out of order. Align by idx, not XML order.
function chartPoints(source: any): Map<number, string> {
  const cache = source?.["c:strRef"]?.["c:strCache"]
    ?? source?.["c:numRef"]?.["c:numCache"]
    ?? source?.["c:strLit"] ?? source?.["c:numLit"];
  const points = new Map<number, string>();
  for (const point of asArray(cache?.["c:pt"])) {
    const index = Number(point["@_idx"]);
    if (Number.isInteger(index) && index >= 0) {
      points.set(index, textValue(point["c:v"]));
    }
  }
  return points;
}

function chartLabel(tx: any): string {
  return extractParagraphs(tx?.["c:rich"]).trim()
    || textValue(tx?.["c:v"]) || chartPoints(tx).get(0) || "";
}

function convertChart(document: any, limits?: Partial<ResourceLimits>): string {
  const chart = document["c:chartSpace"]?.["c:chart"];
  const title = chartLabel(chart?.["c:title"]?.["c:tx"]);
  const parts = title ? ["### " + title] : [];

  for (const [key, plots] of Object.entries(chart?.["c:plotArea"] ?? {})) {
    if (!key.endsWith("Chart")) continue;
    for (const plot of asArray<any>(plots)) {
      const series = asArray(plot["c:ser"]);
      if (!series.length) continue;
      const header: string[] = [];
      const columns: Map<number, string>[] = [];
      const indices = new Set<number>();
      const xy = series.some((s) => s["c:xVal"] != null);
      const categories = new Map<number, string>();
      if (!xy) {
        header.push("Category");
        columns.push(categories);
      }
      for (const [i, item] of series.entries()) {
        const label = chartLabel(item["c:tx"]) || "Series " + (i + 1);
        if (xy) {
          header.push(label + " X", label + " Y");
          columns.push(chartPoints(item["c:xVal"]), chartPoints(item["c:yVal"]));
          if (item["c:bubbleSize"]) {
            header.push(label + " Size");
            columns.push(chartPoints(item["c:bubbleSize"]));
          }
        } else {
          for (const [idx, name] of chartPoints(item["c:cat"])) {
            categories.set(idx, name);
          }
          header.push(label);
          columns.push(chartPoints(item["c:val"]));
        }
      }
      for (const column of columns) {
        for (const idx of column.keys()) indices.add(idx);
      }
      checkLimit(limitsFor(limits), "maxTableCells", (indices.size + 1) * header.length);
      const rows = [...indices].sort((a, b) => a - b).map((idx) =>
        columns.map((column) => column.get(idx) ?? ""),
      );
      parts.push(markdownTable([header, ...rows], limits));
    }
  }
  return parts.join("\n\n");
}

function extractAllText(obj: any): string {
  if (typeof obj !== "object" || obj === null) return "";
  if (obj["a:p"]) return extractParagraphs(obj);
  return Object.values(obj).map(extractAllText).filter(Boolean).join("\n");
}

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}
