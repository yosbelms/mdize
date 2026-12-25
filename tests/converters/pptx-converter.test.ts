import JSZip from "jszip";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { PptxConverter } from "../../src/converters/pptx-converter.js";

const TEST_FILES = join(import.meta.dirname, "../test-files");

describe("PptxConverter", () => {
  const converter = new PptxConverter();

  describe("accepts", () => {
    it("accepts .pptx", () => {
      expect(converter.accepts(Buffer.from(""), { extension: ".pptx" })).toBe(true);
    });

    it("accepts PPTX mimetype", () => {
      expect(
        converter.accepts(Buffer.from(""), {
          mimetype:
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        }),
      ).toBe(true);
    });

    it("rejects .docx", () => {
      expect(converter.accepts(Buffer.from(""), { extension: ".docx" })).toBe(false);
    });
  });

  describe("convert", () => {
    it("converts test.pptx with slide text", async () => {
      const buf = await readFile(join(TEST_FILES, "test.pptx"));
      const result = await converter.convert(buf, { extension: ".pptx" });

      // Known content from Python test vectors
      expect(result.markdown).toContain("2cdda5c8-e50e-4db4-b5f0-9722a649f455");
      expect(result.markdown).toContain("04191ea8-5c73-4215-a1d3-1cfb43aaaf12");
      expect(result.markdown).toContain("1b92870d-e3b5-4e65-8153-919f4ff45592");
      expect(result.markdown).toContain(
        "AutoGen: Enabling Next-Gen LLM Applications via Multi-Agent Conversation",
      );
    });

    it("extracts image references", async () => {
      const buf = await readFile(join(TEST_FILES, "test.pptx"));
      const result = await converter.convert(buf, { extension: ".pptx" });

      // Should have image markdown
      expect(result.markdown).toMatch(/!\[.*\]\(.*\)/);
    });

    it("preserves spaces around styled runs and picture descriptions", async () => {
      const buf = await readFile(join(TEST_FILES, "test.pptx"));
      const { markdown } = await converter.convert(buf, { extension: ".pptx" });
      expect(markdown).toContain("AutoGen is an open-source framework");
      expect(markdown).toContain("tasks. AutoGen agents");
      expect(markdown).toContain("Using AutoGen, developers");
      expect(markdown).toContain("![The first page of the AutoGen ArXiv paper.");
    });

    it("keeps line breaks and fields in their original run order", async () => {
      const zip = await JSZip.loadAsync(await readFile(join(TEST_FILES, "test.pptx")));
      zip.file("ppt/slides/slide2.xml", [
        "<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p>",
        "<a:r><a:t>First</a:t></a:r><a:br/>",
        '<a:fld id="1"><a:t>002</a:t></a:fld>',
        '<a:r><a:t xml:space="preserve"> items</a:t></a:r>',
        "</a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>",
      ].join(""));
      const buf = await zip.generateAsync({ type: "nodebuffer" });
      const { markdown } = await converter.convert(buf, { extension: ".pptx" });
      expect(markdown).toContain("First\n002 items");
    });

    it("converts chart titles, series labels and cached values", async () => {
      const buf = await readFile(join(TEST_FILES, "test.pptx"));
      const { markdown } = await converter.convert(buf, { extension: ".pptx" });
      expect(markdown).toContain("### a3f6004b-6f4f-4ea8-bee3-3741f4dc385f");
      expect(markdown).toContain("| Category | Series 1 |");
      expect(markdown).toContain("| 2000 | 2000 |\n| 2001 | 2001 |\n| 2002 | 2002 |\n| 2003 | 2003 |");
    });

    it("aligns sparse chart series by point index and preserves leading zeros", async () => {
      const zip = await JSZip.loadAsync(await readFile(join(TEST_FILES, "test.pptx")));
      zip.file("ppt/charts/chart1.xml", '<c:chartSpace><c:chart><c:plotArea><c:lineChart>' +
        '<c:ser><c:tx><c:v>Jan</c:v></c:tx><c:cat><c:strLit>' +
        '<c:pt idx="1"><c:v>002</c:v></c:pt><c:pt idx="0"><c:v>001</c:v></c:pt>' +
        '</c:strLit></c:cat><c:val><c:numLit><c:pt idx="1"><c:v>0</c:v></c:pt>' +
        '</c:numLit></c:val></c:ser><c:ser><c:tx><c:v>Feb</c:v></c:tx>' +
        '<c:val><c:numLit><c:pt idx="0"><c:v>3</c:v></c:pt></c:numLit></c:val>' +
        '</c:ser></c:lineChart></c:plotArea></c:chart></c:chartSpace>');
      const buf = await zip.generateAsync({ type: "nodebuffer" });
      const { markdown } = await converter.convert(buf, { extension: ".pptx" });
      expect(markdown).toContain("| Category | Jan | Feb |");
      expect(markdown).toContain("| 001 |  | 3 |\n| 002 | 0 |  |");
    });
  });
});
