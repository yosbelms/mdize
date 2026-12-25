# Mdize

Convert documents to Markdown, preserving their structure (headings, lists, tables, links, images). The Markdown output is designed to be processed by AI, not humans.

An attempt to port to TypeScript [markitdown](https://github.com/microsoft/markitdown) Python library from Microsoft.

## Supported Formats

| Format | Extensions | Notes |
|--------|-----------|-------|
| PDF | `.pdf` | Rich text, links, borderless tables, form fields, optional OCR for scans and images |
| DOCX | `.docx` | Word equations as LaTeX, formatted text, tables, optional image OCR |
| PPTX | `.pptx` | Slides, tables, cached chart data, images, notes, optional image OCR |
| XLSX | `.xlsx` | Sheet tables, cached formula results, optional image OCR with cell addresses |
| HTML | `.html`, `.htm` | Strips scripts/styles, preserves structure |
| CSV | `.csv` | Markdown table with charset auto-detection |
| Images | `.jpg`, `.png` | EXIF metadata + optional OCR with table detection |
| XML/RSS | `.xml`, `.rss`, `.atom` | RSS and Atom feed parsing |
| Plain text | `.txt`, `.md`, `.json` | Passthrough with charset handling |

## Installation

```bash
npm install mdize
```

Requires Node.js 20.18.1 or later in the 20.x series, or Node.js 22.3.0 and above. The package uses ES modules.

## Usage

```typescript
import { Mdize } from "mdize";

const converter = new Mdize();

// Convert a file
const result = await converter.convertFile("document.pdf");
console.log(result.markdown);

// Convert a buffer
import { readFile } from "node:fs/promises";
const buffer = await readFile("spreadsheet.xlsx");
const result2 = await converter.convertBuffer(buffer, { extension: ".xlsx" });
console.log(result2.markdown);

// Auto-detect: string = file path, Buffer = raw data
const result3 = await converter.convert("presentation.pptx");
```

### Options

```typescript
// Keep full data URIs (e.g. base64 images in DOCX/PPTX)
const result = await converter.convertFile("doc.docx", { keepDataUris: true });

// Read a scanned document in English
const scan = await converter.convertFile("invoice.pdf", { ocr: true });

// Provide charset hint for non-UTF8 files
const csv = await converter.convertBuffer(csvBuffer, {
  extension: ".csv",
  charset: "cp932",
});
```

Mdize checks binary signatures and recognizes common text formats in buffers without a filename. For ambiguous content, pass a filename, extension, MIME type or charset in `StreamInfo`. Both `convert` and `convertFile` accept a `streamInfo` option.

### Local OCR

OCR is off by default. With `ocr: true`, Tesseract.js runs locally and may download the English language model on first use. For fully offline OCR, point `languagePath` to a directory containing uncompressed models. This example needs `eng.traineddata` and `spa.traineddata`.

```typescript
const report = await converter.convertFile("report.pdf", {
  ocr: { languages: "eng+spa", languagePath: "/path/to/tessdata", dpi: 200 },
});
```

Mdize renders PDF pages without extractable text at 200 DPI by default. On mixed pages it keeps native text and reads image regions in approximate vertical order. Overlapping regions and existing OCR layers may duplicate text. Standalone and embedded Office images support JPEG and PNG. Check `FileConversionError.attempts` for worker or model errors.

### Resource limits

Set limits for an instance or override individual values for one conversion. A breach throws `ResourceLimitError` with `limit`, `maximum`, and `actual` properties and stops converter fallback.

```typescript
const bounded = new Mdize({ limits: { maxInputBytes: 16 * 1024 * 1024 } });
const pages = await bounded.convertFile("report.pdf", { limits: { maxPdfPages: 50 } });
```

The package exports `DEFAULT_LIMITS` and the `ResourceLimits` type. Values must be non-negative integers.

| Scope | Defaults |
|---|---|
| Conversion | `maxInputBytes` 128 MiB, `maxOutputChars` 10,000,000 |
| PDF | `maxPdfPages` 1,000, `maxCharsPerPage` 100,000, `maxTotalChars` 2,000,000 |
| Office archive | `maxArchiveEntries` 10,000, `maxMemberBytes` 32 MiB, `maxArchiveBytes` 128 MiB expanded, `maxCompressionRatio` 100 per entry |
| Images and OCR | `maxImageBytes` 20 MiB, `maxImagePixels` 40,000,000 per image or PDF render, `maxOcrImages` 100 per document |
| Table expansion | `maxTableCells` 1,000,000 per table |

These checks bound input, output and selected processing steps. Use process-level memory and time limits when handling untrusted files.

### Conversion details

PDF form values appear in a field/value table. Hidden and password widgets are skipped. Table detection uses text positions, so complex layouts can require review. Common Word equations, including fractions, powers, roots and matrices, become inline or display LaTeX. Unrecognized equation structures may lose formatting.

Excel formulas without a cached result are shown as formula text. Mdize does not recalculate workbooks. PowerPoint chart extraction reads values stored in the chart XML and does not open linked spreadsheets.

### Custom Converters

Lower priority numbers run first. At equal priority the most recently registered converter runs first.

```typescript
import { Mdize, DocumentConverter, PRIORITY_SPECIFIC } from "mdize";

class MyConverter extends DocumentConverter {
  accepts(input, info) {
    return info.extension === ".custom";
  }

  async convert(input, info, options) {
    return { markdown: input.toString("utf-8") };
  }
}

const converter = new Mdize();
converter.register(new MyConverter(), PRIORITY_SPECIFIC);
```

## API

### `Mdize`

| Method | Description |
|--------|-------------|
| `convert(source, options?)` | Auto-detect: file path (string) or Buffer |
| `convertFile(path, options?)` | Convert a local file |
| `convertBuffer(buffer, info?, options?)` | Convert a Buffer with optional metadata |
| `register(converter, priority?)` | Register a custom converter |

### `ConversionResult`

```typescript
interface ConversionResult {
  markdown: string;  // The converted Markdown
  title?: string;    // Document title (from HTML <title>, etc.)
}
```

### `StreamInfo`

```typescript
interface StreamInfo {
  filename?: string;
  extension?: string;  // e.g. ".pdf"
  mimetype?: string;   // e.g. "application/pdf"
  charset?: string;    // e.g. "utf-8", "cp932"
}
```

### `ConvertOptions`

```typescript
interface ConvertOptions {
  url?: string;          // URL context for the document
  keepDataUris?: boolean; // Keep full base64 data URIs
  ocr?: boolean | OcrOptions;
  limits?: Partial<ResourceLimits>;
}
```

## Development

```bash
npm test          # Run tests
MDIZE_TESSDATA=/path/to/tessdata npm test  # Include offline OCR with eng.traineddata
npm run build     # Build ESM and TypeScript declarations
npm run typecheck # Type check
```

## License

MIT
