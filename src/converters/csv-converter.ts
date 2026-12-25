import { checkLimit, limitsFor } from "../limits.js";
import { decodeText } from "../detection.js";
import { markdownTable } from "./markdown-table.js";
import { parse } from "csv-parse/sync";
import {
  DocumentConverter,
  type StreamInfo,
  type ConversionResult,
  type ConvertOptions,
} from "../base-converter.js";

const CSV_EXTENSIONS = new Set([".csv"]);
const CSV_MIMETYPES = new Set(["text/csv", "application/csv"]);

export class CsvConverter extends DocumentConverter {
  accepts(_input: Buffer, info: StreamInfo): boolean {
    if (info.extension && CSV_EXTENSIONS.has(info.extension)) return true;
    if (info.mimetype && CSV_MIMETYPES.has(info.mimetype)) return true;
    return false;
  }

  async convert(
    input: Buffer,
    info: StreamInfo,
    options?: ConvertOptions,
  ): Promise<ConversionResult> {
    const text = decodeText(input, info);
    const limits = limitsFor(options?.limits);
    let width = 0, rows = 0;
    const records: string[][] = parse(text, {
      relax_column_count: true,
      skip_empty_lines: true,
      on_record(row: string[]) {
        width = Math.max(width, row.length);
        checkLimit(limits, "maxTableCells", ++rows * width);
        return row;
      },
    });

    return { markdown: markdownTable(records, limits) };
  }
}
