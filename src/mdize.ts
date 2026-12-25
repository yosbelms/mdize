import { createReadStream } from "node:fs";
import { extname, basename } from "node:path";
import { detectInfo } from "./detection.js";
import { checkLimit, limitsFor, ResourceLimitError, type ResourceLimits } from "./limits.js";
import {
  DocumentConverter,
  type StreamInfo,
  type ConversionResult,
  type ConvertOptions,
} from "./base-converter.js";
import {
  UnsupportedFormatError,
  FileConversionError,
  type FailedConversionAttempt,
} from "./errors.js";
import { XmlRssConverter } from "./converters/xml-rss-converter.js";
import { HtmlConverter } from "./converters/html-converter.js";
import { PdfConverter } from "./converters/pdf-converter.js";
import { DocxConverter } from "./converters/docx-converter.js";
import { PptxConverter } from "./converters/pptx-converter.js";
import { XlsxConverter } from "./converters/xlsx-converter.js";
import { CsvConverter } from "./converters/csv-converter.js";
import { ImageConverter } from "./converters/image-converter.js";
import { PlainTextConverter } from "./converters/plain-text-converter.js";

export const PRIORITY_SPECIFIC = 0.0;
export const PRIORITY_GENERIC = 10.0;

interface ConverterRegistration {
  converter: DocumentConverter;
  priority: number;
}

export interface MdizeOptions {
  /** If false, no built-in converters are registered. Default: true */
  enableBuiltins?: boolean;
  limits?: Partial<ResourceLimits>;
}

export class Mdize {
  private registrations: ConverterRegistration[] = [];

  private readonly limits: ResourceLimits;

  constructor(options?: MdizeOptions) {
    this.limits = limitsFor(options?.limits);
    const enableBuiltins = options?.enableBuiltins ?? true;
    if (enableBuiltins) {
      this.registerBuiltins();
    }
  }

  register(converter: DocumentConverter, priority = PRIORITY_SPECIFIC): void {
    this.registrations.unshift({ converter, priority });
  }

  async convert(
    source: string | Buffer,
    options?: ConvertOptions & { streamInfo?: StreamInfo },
  ): Promise<ConversionResult> {
    if (typeof source === "string") {
      return this.convertFile(source, options);
    }
    return this.convertBuffer(source, options?.streamInfo, options);
  }

  async convertFile(
    filePath: string,
    options?: ConvertOptions & { streamInfo?: StreamInfo },
  ): Promise<ConversionResult> {
    const limits = limitsFor({ ...this.limits, ...options?.limits });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of createReadStream(filePath)) {
      size += chunk.length;
      checkLimit(limits, "maxInputBytes", size);
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks, size);
    const info: StreamInfo = {
      filename: basename(filePath),
      extension: extname(filePath).toLowerCase(),
      ...options?.streamInfo,
      localPath: filePath,
    };
    return this.convertBuffer(buffer, info, options);
  }

  async convertBuffer(
    buffer: Buffer,
    info?: StreamInfo,
    options?: ConvertOptions,
  ): Promise<ConversionResult> {
    const limits = limitsFor({ ...this.limits, ...options?.limits });
    checkLimit(limits, "maxInputBytes", buffer.length);
    const guesses = await detectInfo(buffer, info, limits);
    const sorted = [...this.registrations].sort(
      (a, b) => a.priority - b.priority,
    );

    const attempts: FailedConversionAttempt[] = [];

    for (const guess of guesses) {
      for (const { converter } of sorted) {
        if (!converter.accepts(buffer, guess)) continue;
        try {
          const result = await converter.convert(buffer, guess, { ...options, limits });
          checkLimit(limits, "maxOutputChars", result.markdown.length);
          return result;
        } catch (err) {
          if (err instanceof ResourceLimitError) throw err;
          attempts.push({
            converter: converter.constructor.name,
            error: err instanceof Error ? err : new Error(String(err)),
          });
        }
      }
    }

    const resolvedInfo = guesses[0];
    if (attempts.length > 0) {
      throw new FileConversionError(
        `All matching converters failed for ${resolvedInfo.filename ?? "input"}`,
        attempts,
      );
    }

    throw new UnsupportedFormatError(
      `No converter found for ${resolvedInfo.filename ?? "input"} (mimetype: ${resolvedInfo.mimetype ?? "unknown"}, ext: ${resolvedInfo.extension ?? "unknown"})`,
    );
  }

  private registerBuiltins(): void {
    // Specific format converters (priority 0.0)
    this.register(new XmlRssConverter());
    this.register(new HtmlConverter());
    this.register(new PdfConverter());
    this.register(new DocxConverter());
    this.register(new PptxConverter());
    this.register(new XlsxConverter());
    this.register(new CsvConverter());
    this.register(new ImageConverter());

    // Generic fallback (priority 10.0)
    this.register(new PlainTextConverter(), PRIORITY_GENERIC);
  }
}
