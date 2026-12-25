import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { expect, it } from "vitest";
import { Mdize, detectTables } from "../src/index.js";

const files = join(import.meta.dirname, "test-files");
const md = new Mdize();

it("preserves inline and display Word equations through HTML conversion", async () => {
  const zip = await JSZip.loadAsync(await readFile(join(files, "test.docx")));
  zip.file("word/document.xml", [
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"',
    ' xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body>',
    '<w:p><w:r><w:t xml:space="preserve">Given </w:t></w:r>',
    '<m:oMath><m:r><m:t>m=1</m:t></m:r></m:oMath></w:p>',
    '<w:p><m:oMathPara><m:oMath><m:f><m:num><m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e>',
    '<m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup></m:num><m:den>',
    '<m:rad><m:e><m:r><m:t>α</m:t></m:r></m:e></m:rad></m:den></m:f>',
    '</m:oMath></m:oMathPara></w:p></w:body></w:document>',
  ].join(""));
  const { markdown } = await md.convertBuffer(await zip.generateAsync({ type: "nodebuffer" }));
  expect(markdown).toContain("Given $m=1$");
  expect(markdown).toContain("$$\\frac{x^{2}}{\\sqrt{\\alpha}}$$");
});

it("keeps centered group headings with their aligned field pairs", () => {
  const words = [
    { x0: 40, x1: 120, top: 10, text: "Customer" },
    { x0: 260, x1: 350, top: 10, text: "Vehicle" },
    ...[["Name", "Jane", "Year", "2025"], ["City", "Lima", "Make", "Ford"]]
      .flatMap((row, i) => row.map((text, j) => ({
        text, x0: j * 110, x1: j * 110 + 40, top: 22 + 15 * i + j / 2,
      }))),
  ];
  const result = detectTables(words, { pageWidth: 500 });
  expect(result).toContain("| Customer |  | Vehicle |  |");
  expect(result).toContain("| Name | Jane | Year | 2025 |");
});

it("recognizes repeated two-column forms", () => {
  const words = [["Field", "Value"], ["Date", "Yesterday"], ["Name", "Robin"]]
    .flatMap((row, i) => row.map((text, j) => ({
      text, x0: j * 140, x1: j * 140 + 70, top: i * 20,
    })));
  expect(detectTables(words, { pageWidth: 420 })).toContain("| Name | Robin |");
});

// Construct a small PDF using a real DCT raster. The mixed variant includes
// native text above and below the image, plus a fillable field.
function imagePdf(jpeg: Buffer, mixed = false) {
  const content = [
    mixed ? "BT /F1 12 Tf 20 180 Td (Before) Tj ET" : "",
    "q 400 0 0 80 0 60 cm /Im1 Do Q",
    mixed ? "BT /F1 12 Tf 20 30 Td (After) Tj ET" : "",
  ].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R " + (mixed ? "/AcroForm << /Fields [7 0 R 8 0 R 9 0 R] >>" : "") + " >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Contents 4 0 R " +
      (mixed ? "/Annots [7 0 R 8 0 R 9 0 R] " : "") +
      "/Resources << /XObject << /Im1 5 0 R >> /Font << /F1 6 0 R >> >> >>",
    "<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream",
    "<< /Type /XObject /Subtype /Image /Width 800 /Height 160 /ColorSpace /DeviceRGB " +
      "/BitsPerComponent 8 /Filter /DCTDecode /Length " + jpeg.length + " >>\nstream\n" +
      jpeg.toString("latin1") + "\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Annot /Subtype /Widget /FT /Tx /T (Customer) /V (Rosa) /Rect [20 5 150 20] /P 3 0 R >>",
    "<< /Type /Annot /Subtype /Widget /FT /Tx /T (Password) /Ff 8192 /V (Private) /Rect [0 0 20 20] /P 3 0 R >>",
    "<< /Type /Annot /Subtype /Widget /FT /Tx /T (Hidden) /F 2 /V (Internal) /Rect [0 0 20 20] /P 3 0 R >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = ["0000000000 65535 f "];
  for (const [i, object] of objects.entries()) {
    offsets.push(String(pdf.length).padStart(10, "0") + " 00000 n ");
    pdf += (i + 1) + " 0 obj\n" + object + "\nendobj\n";
  }
  const xref = pdf.length;
  pdf += "xref\n0 " + offsets.length + "\n" + offsets.join("\n") +
    "\ntrailer\n<< /Size " + offsets.length + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF";
  return Buffer.from(pdf, "latin1");
}

function raster() {
  const canvas = createCanvas(800, 160);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, 800, 160);
  ctx.fillStyle = "black";
  ctx.font = "64px sans-serif";
  ctx.fillText("Invoice 12345", 70, 100);
  return canvas;
}

it("extracts PDF form values without OCR and checks pixel limits before rendering", async () => {
  const jpeg = raster().toBuffer("image/jpeg");
  const mixed = await md.convertBuffer(imagePdf(jpeg, true));
  expect(mixed.markdown).toContain("| Customer | Rosa |");
  expect(mixed.markdown).not.toMatch(/Password|Private|Hidden|Internal/);
  await expect(md.convertBuffer(imagePdf(jpeg), {}, { ocr: true, limits: { maxOcrImages: 0 } }))
    .rejects.toMatchObject({ limit: "maxOcrImages" });
  expect((await md.convertBuffer(imagePdf(jpeg))).markdown).toBe("");
  await expect(md.convertBuffer(imagePdf(jpeg), {}, { ocr: true, limits: { maxImagePixels: 10 } }))
    .rejects.toMatchObject({ limit: "maxImagePixels" });
});

const languagePath = process.env.MDIZE_TESSDATA;
it.skipIf(!languagePath)("recognizes real scanned PDFs and embedded images locally", async () => {
  const canvas = raster();
  const png = canvas.toBuffer("image/png"), jpeg = canvas.toBuffer("image/jpeg");
  const options = { ocr: { languagePath, languages: "eng" } };
  const convert = async (input: Buffer) => (await md.convertBuffer(input, {}, options)).markdown;
  expect(await convert(imagePdf(jpeg))).toContain("Invoice 12345");
  expect(await convert(imagePdf(jpeg, true))).toMatch(/Before[\s\S]*Invoice 12345[\s\S]*After/);

  const doc = await JSZip.loadAsync(await readFile(join(files, "test.docx")));
  doc.file("word/media/image1.png", png);
  expect(await convert(await doc.generateAsync({ type: "nodebuffer" }))).toContain("Invoice 12345");

  const deck = await JSZip.loadAsync(await readFile(join(files, "test.pptx")));
  deck.file("ppt/media/image1.jpeg", jpeg);
  deck.file("ppt/media/image2.jpg", jpeg);
  expect((await convert(await deck.generateAsync({ type: "nodebuffer" }))).match(/Invoice 12345/g))
    .toHaveLength(2);

  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Sheet");
  sheet.addImage(book.addImage({ extension: "png", base64: png.toString("base64") }), "B3:D5");
  expect(await convert(Buffer.from(await book.xlsx.writeBuffer()))).toContain("**Image at B3**\n\nInvoice 12345");
}, 60_000);
