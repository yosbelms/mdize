import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import JSZip from "jszip";
import iconv from "iconv-lite";
import { Mdize, ResourceLimitError, UnsupportedFormatError } from "../src/index.js";

const files = join(import.meta.dirname, "test-files");

describe("conversion limits", () => {
  it("enforces bounded file reads and per-call overrides without changing defaults", async () => {
    const md = new Mdize({ limits: { maxInputBytes: 4 } });
    await expect(md.convertFile(join(files, "test.pdf"))).rejects.toMatchObject({ limit: "maxInputBytes" });
    await expect(md.convertBuffer(Buffer.from("hello"), {}, { limits: { maxInputBytes: 5 } }))
      .resolves.toMatchObject({ markdown: "hello" });
    await expect(md.convertBuffer(Buffer.from("hello"))).rejects.toBeInstanceOf(ResourceLimitError);
    expect(() => new Mdize({ limits: { maxInputBytes: NaN } })).toThrow(RangeError);
  });

  it("stops dispatch on a limit error, including in custom converters", async () => {
    const md = new Mdize({ limits: { maxOutputChars: 3 } });
    const fallback = vi.fn();
    md.register({ accepts: () => true, convert: fallback });
    md.register({ accepts: () => true, convert: async () => ({ markdown: "excess" }) });
    await expect(md.convertBuffer(Buffer.from("x"))).rejects.toMatchObject({ limit: "maxOutputChars" });
    expect(fallback).not.toHaveBeenCalled();
  });

  it.each([
    ["test.docx", "maxArchiveEntries"],
    ["test.pptx", "maxMemberBytes"],
    ["test.xlsx", "maxArchiveBytes"],
    ["test.docx", "maxCompressionRatio"],
    ["test.xlsx", "maxTableCells"],
    ["test.pdf", "maxCharsPerPage"],
    ["test.pdf", "maxTotalChars"],
    ["test.pdf", "maxOutputChars"],
    ["test.pdf", "maxPdfPages"],
    ["test.jpg", "maxImageBytes"],
    ["test.jpg", "maxImagePixels"],
    ["test.jpg", "maxOcrImages"],
  ])("limits %s using %s", async (file, limit) => {
    await expect(new Mdize().convertFile(join(files, file), {
      limits: { [limit]: 0 }, ocr: file.endsWith(".jpg"),
    })).rejects.toMatchObject({ name: "ResourceLimitError", limit });
  });

  it("bounds rectangular expansion before padding ragged rows", async () => {
    const csv = Buffer.from("a,b,c\n1\n2");
    await expect(new Mdize().convertBuffer(csv, { extension: ".csv", mimetype: "text/csv" },
      { limits: { maxTableCells: 8 } })).rejects.toMatchObject({ limit: "maxTableCells", actual: 9 });
  });
});

describe("format detection", () => {
  const md = new Mdize();
  it.each([
    ["<h1>Heading</h1>", "# Heading"],
    ['{"name":"Santiago"}', '{"name":"Santiago"}'],
    ["Simple words", "Simple words"],
    ["name,value\none,1", "| name | value |"],
    ["<rss><channel><title>Latest</title></channel></rss>", "# Latest"],
  ])("detects %s without stream info", async (source, expected) => {
    expect((await md.convertBuffer(Buffer.from(source))).markdown).toContain(expected);
  });

  it("honors file overrides and falls back to text for generic binary filenames", async () => {
    const file = join(files, "test_mskanji.csv");
    const result = await md.convert(file, { streamInfo: { extension: "txt", charset: "cp932" } });
    expect(result.markdown).toContain("佐藤太郎");
    expect(result.markdown).not.toContain("| ---");
    expect(await md.convertBuffer(Buffer.from("Hello!"), { filename: "attachment.bin" }))
      .toEqual({ markdown: "Hello!" });
  });

  it("detects CP932, UTF-16 and MIME charset parameters", async () => {
    const buf = await readFile(join(files, "test_mskanji.csv"));
    expect((await md.convertBuffer(buf)).markdown).toContain("髙橋淳");
    expect((await md.convertFile(join(files, "test_mskanji.csv"))).markdown).toContain("佐藤太郎");
    const html = iconv.encode("<h1>Ñandú</h1>", "windows-1252");
    expect((await md.convertBuffer(html, { mimetype: "Text/HTML; charset=windows-1252" })).markdown)
      .toBe("# Ñandú");
    expect((await md.convertBuffer(Buffer.from("\ufeff<h1>冬</h1>", "utf16le"))).markdown).toBe("# 冬");
  });

  it("distinguishes real Office members from filenames mentioned in ZIP contents", async () => {
    const zip = new JSZip();
    zip.file("readme.txt", "See word/document.xml and xl/workbook.xml");
    const data = await zip.generateAsync({ type: "nodebuffer" });
    await expect(md.convertBuffer(data, { extension: ".txt" })).rejects.toThrow(UnsupportedFormatError);
  });

  it("uses binary signatures for mislabeled files and preserves unrecognized binaries", async () => {
    const buf = await readFile(join(files, "test.docx"));
    expect((await md.convertBuffer(buf, { extension: ".txt" })).markdown).toContain("# Abstract");
    await expect(md.convertBuffer(Buffer.from([0, 1, 2, 3]))).rejects.toThrow(UnsupportedFormatError);
  });

  it("tries inferred HTML after a failed hint and honors a user override at equal priority", async () => {
    const m = new Mdize();
    const bad = vi.fn().mockRejectedValue(new Error("declined"));
    m.register({ accepts: (_, info) => info.extension === ".custom", convert: bad });
    const input = Buffer.from("<h1>Hi</h1>");
    expect((await m.convertBuffer(input, { filename: "x.CUSTOM" })).markdown).toBe("# Hi");
    expect(bad).toHaveBeenCalledOnce();
    m.register({ accepts: (_, info) => info.extension === ".html",
      convert: async () => ({ markdown: "custom" }) });
    expect((await m.convertBuffer(input)).markdown).toBe("custom");
  });
});
