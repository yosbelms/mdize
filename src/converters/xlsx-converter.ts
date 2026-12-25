import { withOcr } from "../ocr.js";
import { officeArchive } from "../office-archive.js";
import { checkLimit, limitsFor } from "../limits.js";
import ExcelJS from "exceljs";
import {
  DocumentConverter,
  type StreamInfo,
  type ConversionResult,
  type ConvertOptions,
} from "../base-converter.js";
import { markdownTable } from "./markdown-table.js";

const XLSX_EXTENSIONS = new Set([".xlsx"]);
const XLSX_MIMETYPES = new Set([
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

export class XlsxConverter extends DocumentConverter {
  accepts(_input: Buffer, info: StreamInfo): boolean {
    if (info.extension && XLSX_EXTENSIONS.has(info.extension)) return true;
    if (info.mimetype && XLSX_MIMETYPES.has(info.mimetype)) return true;
    return false;
  }

  async convert(
    input: Buffer,
    _info: StreamInfo,
    options?: ConvertOptions,
  ): Promise<ConversionResult> {
    const limits = limitsFor(options?.limits);
    const zip = await officeArchive(input, limits);
    const buffer = await zip.generateAsync({ type: "nodebuffer" });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);

    return withOcr(options, async (ocr) => {
      const parts: string[] = [];
      for (const sheet of workbook.worksheets) {
        parts.push("## " + sheet.name);
        const rows: string[][] = [];
        let width = 0;
        sheet.eachRow((row) => {
          width = Math.max(width, row.cellCount);
          checkLimit(limits, "maxTableCells", (rows.length + 1) * width);
          const cells: string[] = [];
          row.eachCell({ includeEmpty: true }, (cell) => cells.push(cellToString(cell)));
          rows.push(cells);
        });
        if (rows.length) parts.push(markdownTable(rows, limits));
        if (!ocr) continue;
        for (const { imageId, range } of sheet.getImages()) {
          const image = workbook.getImage(Number(imageId));
          if (!image?.buffer || !/^(png|jpe?g)$/i.test(image.extension)) continue;
          const text = await ocr.recognize(Buffer.from(image.buffer));
          if (text) {
            const cell = sheet.getCell(range.tl.nativeRow + 1, range.tl.nativeCol + 1);
            parts.push("**Image at " + cell.address + "**\n\n" + text);
          }
        }
      }
      return { markdown: parts.join("\n\n").trim() };
    });
  }
}

function cellToString(cell: ExcelJS.Cell): string {
  // ExcelJS omits falsy cached results from cell.value, including zero.
  const value = cell.type === ExcelJS.ValueType.Formula
    ? cell.result ?? `=${cell.formula}`
    : cell.value;
  if (value == null) return "";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    if ("error" in value) return value.error;
    if ("richText" in value) return value.richText.map((run) => run.text).join("");
    if ("text" in value) return value.text;
  }
  return String(value);
}
