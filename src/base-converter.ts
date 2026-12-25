import type { ResourceLimits } from "./limits.js";

export interface StreamInfo {
  filename?: string;
  localPath?: string;
  extension?: string;
  mimetype?: string;
  charset?: string;
  url?: string;
}

export interface ConversionResult {
  markdown: string;
  title?: string;
}

export interface OcrOptions {
  /** Tesseract language code or codes, e.g. "eng+spa". */
  languages?: string;
  /** Directory containing uncompressed .traineddata files for offline use. */
  languagePath?: string;
  /** PDF rendering resolution. Default 200. */
  dpi?: number;
}

export interface ConvertOptions {
  limits?: Partial<ResourceLimits>;
  /** URL context for the document (used by specialized HTML converters) */
  url?: string;
  /** Keep data URIs in full instead of truncating */
  keepDataUris?: boolean;
  /** Enable OCR for images, PDF pages and Office documents (default: false) */
  ocr?: boolean | OcrOptions;
}

export abstract class DocumentConverter {
  abstract accepts(input: Buffer, info: StreamInfo): boolean;
  abstract convert(
    input: Buffer,
    info: StreamInfo,
    options?: ConvertOptions,
  ): Promise<ConversionResult>;
}
