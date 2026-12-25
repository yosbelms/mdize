import { randomUUID } from "node:crypto";
import { load } from "cheerio";
import { replaceMath } from "./office-math.js";
import { limitsFor } from "../limits.js";
import { withOcr } from "../ocr.js";
import { officeArchive } from "../office-archive.js";
import mammoth from "mammoth";
import {
  DocumentConverter,
  type StreamInfo,
  type ConversionResult,
  type ConvertOptions,
} from "../base-converter.js";
import { convertHtmlString } from "./html-converter.js";

const DOCX_EXTENSIONS = new Set([".docx"]);
const DOCX_MIMETYPES = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

export class DocxConverter extends DocumentConverter {
  accepts(_input: Buffer, info: StreamInfo): boolean {
    if (info.extension && DOCX_EXTENSIONS.has(info.extension)) return true;
    if (info.mimetype && DOCX_MIMETYPES.has(info.mimetype)) return true;
    return false;
  }

  async convert(
    input: Buffer,
    _info: StreamInfo,
    options?: ConvertOptions,
  ): Promise<ConversionResult> {
    const zip = await officeArchive(input, limitsFor(options?.limits));
    const prefix = "mdize" + randomUUID().replaceAll("-", "");
    const fragments: string[] = [];
    const placeholder = (value: string) => prefix + (fragments.push(value) - 1) + "end";
    await replaceMath(zip, placeholder);
    const buffer = await zip.generateAsync({ type: "nodebuffer" });
    const result = await mammoth.convertToHtml({ buffer }, { externalFileAccess: false });
    let html = result.value;
    if (options?.ocr) {
      const $ = load(html);
      await withOcr(options, async (ocr) => {
        if (!ocr) return;
        for (const img of $("img").toArray()) {
          const src = $(img).attr("src") ?? "";
          const match = /^data:image\/(?:jpeg|jpg|png);base64,/i.exec(src);
          if (!match) continue;
          const text = await ocr.recognize(Buffer.from(src.slice(match[0].length), "base64"));
          if (text) $(img).after(placeholder("\n\n" + text + "\n\n"));
        }
      });
      html = $.html();
    }
    const converted = convertHtmlString(html, options);
    converted.markdown = converted.markdown.replace(
      new RegExp(prefix + "(\\d+)end", "g"), (_, i) => fragments[Number(i)],
    );
    return converted;
  }
}
