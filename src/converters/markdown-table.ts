import { checkLimit, limitsFor, type ResourceLimits } from "../limits.js";

/** Render plain cell values without dropping fields from ragged rows. */
export function markdownTable(rows: string[][], overrides?: Partial<ResourceLimits>): string {
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  if (!width) return "";

  const limits = limitsFor(overrides);
  checkLimit(limits, "maxTableCells", width * rows.length);
  checkLimit(limits, "maxOutputChars", width * rows.length * 3);
  let length = 0;
  const lines: string[] = [];
  for (const row of rows) {
    const cells = Array.from({ length: width }, (_, i) =>
      (row[i] ?? "")
        .replace(/\\/g, "\\\\")
        .replace(/\|/g, "\\|")
        .replace(/</g, "&lt;")
        .replace(/\r\n?|\n/g, "<br>"),
    );
    const line = "| " + cells.join(" | ") + " |";
    length += line.length + 1;
    checkLimit(limits, "maxOutputChars", length - 1);
    lines.push(line);
    if (lines.length === 1) {
      const separator = "| " + cells.map(() => "---").join(" | ") + " |";
      length += separator.length + 1;
      checkLimit(limits, "maxOutputChars", length - 1);
      lines.push(separator);
    }
  }
  return lines.join("\n");
}
