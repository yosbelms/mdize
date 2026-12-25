import { isUtf8 } from "node:buffer";
import { extname } from "node:path";
import { parse } from "csv-parse/sync";
import { fileTypeFromBuffer } from "file-type";
import iconv from "iconv-lite";
import jschardet from "jschardet";
import { archiveEntries } from "./office-archive.js";
import { ResourceLimitError, type ResourceLimits } from "./limits.js";
import type { StreamInfo } from "./base-converter.js";

const sampleBytes = 64 * 1024;

function byteOrderMark(input: Buffer): string | undefined {
  if (input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) return "utf8";
  if (input[0] === 0xff && input[1] === 0xfe) return "utf16le";
  if (input[0] === 0xfe && input[1] === 0xff) return "utf16be";
}

function charsetOf(input: Buffer, hint?: string): string {
  if (hint && iconv.encodingExists(hint)) return hint;
  const bom = byteOrderMark(input);
  if (bom) return bom;
  const declared = input.toString("latin1", 0, 2048)
    .match(/<(?:\?xml|meta)\b[^>]*?\b(?:charset|encoding)\s*=\s*["']?([\w.-]+)/i)?.[1];
  if (declared && iconv.encodingExists(declared)) return declared;
  if (isUtf8(input)) return "utf8";
  const sample = input.subarray(0, sampleBytes);
  const guess = jschardet.detect(sample);
  if (guess.confidence > 0.5 && guess.encoding && !/^ascii$/i.test(guess.encoding)
      && iconv.encodingExists(guess.encoding)) return guess.encoding;
  // Short Japanese CSVs with Windows extensions often score poorly in jschardet.
  const sjis = iconv.decode(sample, "cp932");
  const japanese = sjis.match(/[\u3040-\u30ff\u3400-\u9fff]/gu);
  if (!sjis.includes("\ufffd") && japanese && japanese.length >= 3) return "cp932";
  return "windows-1252";
}

export function decodeText(input: Buffer, info: StreamInfo): string {
  return iconv.decode(input, charsetOf(input, info.charset));
}

function textFormat(text: string): string {
  const start = text.trimStart().replace(/^(?:<\?xml[^>]*>|<!--[\s\S]*?-->)\s*/i, "");
  if (/^<(?:[\w.-]+:)?(?:rss|feed)\b/i.test(start)) return ".xml";
  if (/^<(?:!doctype\s+html|html|body|head|div|h[1-6]|p|article|table|ul|ol|section|a|span|strong)\b/i.test(start)) return ".html";
  if (/^[{\[]/.test(start)) return ".json";
  if (start.includes(",") && /[\r\n]/.test(start)) {
    try {
      const rows: string[][] = parse(start, { to: 10, skip_empty_lines: true });
      if (rows.length >= 2 && rows[0].length >= 2) return ".csv";
    } catch { /* Commas in ordinary text. */ }
  }
  return ".txt";
}

const officeTypes = [
  ["word/document.xml", ".docx", "wordprocessingml.document"],
  ["xl/workbook.xml", ".xlsx", "spreadsheetml.sheet"],
  ["ppt/presentation.xml", ".pptx", "presentationml.presentation"],
];

export async function detectInfo(
  input: Buffer,
  info: StreamInfo = {},
  limits: ResourceLimits,
): Promise<StreamInfo[]> {
  const [mime, ...params] = info.mimetype?.split(";") ?? [];
  const extension = info.extension || extname(info.filename ?? "");
  const base: StreamInfo = {
    ...info,
    extension: extension ? ("." + extension.replace(/^\./, "").toLowerCase()) : undefined,
    mimetype: mime?.trim().toLowerCase(),
    charset: info.charset ?? params.join(";").match(/\bcharset\s*=\s*["']?([\w.-]+)/i)?.[1],
  };

  // Read only signatures and uncompressed member names during dispatch.
  // In particular, don't ask a generic sniffer to inflate Office data.
  if (input[0] === 0x50 && input[1] === 0x4b && input[2] === 3 && input[3] === 4) {
    try {
      for await (const { entry } of archiveEntries(input, limits)) {
        const office = officeTypes.find(([name]) => entry.fileName === name);
        if (office) return [{ ...base, extension: office[1],
          mimetype: "application/vnd.openxmlformats-officedocument." + office[2] }];
      }
    } catch (error) {
      if (error instanceof ResourceLimitError) throw error;
      // Let the hinted converter diagnose a corrupt archive.
      return [base];
    }
    return [{ ...base, extension: ".zip", mimetype: "application/zip" }];
  }
  const sample = input.subarray(0, sampleBytes);
  // The UTF-16LE mark also matches an MPEG frame header.
  const detected = byteOrderMark(sample) ? undefined : await fileTypeFromBuffer(sample).catch(() => undefined);
  if (detected && detected.ext !== "xml") {
    return [{ ...base, extension: "." + detected.ext, mimetype: detected.mime }];
  }

  const charset = charsetOf(input, base.charset);
  const text = iconv.decode(sample, charset);
  if (!text.trim() || /[\0-\x08\x0b\x0e-\x1f]/.test(text)) return [base];
  const format = textFormat(text);
  const inferred = { ...base, extension: format, mimetype: undefined, charset };
  const hinted = { ...base, charset };
  if ((!base.extension && !base.mimetype) || base.mimetype === "application/octet-stream"
      || (!base.extension && base.mimetype === "text/plain" && format !== ".txt")) {
    return [inferred, hinted];
  }
  if (format === base.extension) return [hinted];
  // Keep explicit format errors visible. A generic .bin name alone conveys no text type.
  if (format === ".txt" && base.extension !== ".bin") return [hinted];
  return [hinted, inferred];
}
