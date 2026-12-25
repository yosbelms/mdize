import { checkLimit, limitsFor, type ResourceLimits } from "../limits.js";
import { markdownTable } from "./markdown-table.js";

export interface PositionedWord {
  text: string;
  x0: number;
  x1: number;
  top: number;
}

export interface TableDetectorOptions {
  pageWidth: number;
  limits?: Partial<ResourceLimits>;
  yTolerance?: number;
  columnGap?: number;
  globalColumnGap?: number;
  alignTolerance?: number;
  minTableDensity?: number;
  maxColumns?: number;
}

interface RowInfo {
  words: PositionedWord[];
  text: string;
  xGroups: number[];
  isParagraph: boolean;
  hasPartialNumbering: boolean;
  isTableRow: boolean;
  alignedCount: number;
}

const PARTIAL_NUMBERING = /^\.\d+$/;

export function detectTables(
  words: PositionedWord[],
  options: TableDetectorOptions,
): string | null {
  const {
    pageWidth,
    yTolerance = 5,
    columnGap: columnGapOverride,
    globalColumnGap: globalColumnGapOverride,
    alignTolerance: alignToleranceOverride,
    minTableDensity = 0.2,
    maxColumns = 30,
  } = options;

  if (words.length === 0) return null;

  // Use the first baseline in each row as its anchor. Rounding to a grid
  // can split two cells whose positions differ by less than a pixel.
  const grouped: PositionedWord[][] = [];
  for (const word of [...words].sort((a, b) => a.top - b.top)) {
    const row = grouped.at(-1);
    if (!row || word.top - row[0].top > yTolerance) grouped.push([word]);
    else row.push(word);
  }

  const allGaps: number[] = [];
  for (const row of grouped) {
    row.sort((a, b) => a.x0 - b.x0);
    for (let i = 1; i < row.length; i++) {
      const gap = row[i].x0 - row[i - 1].x1;
      if (gap > 0) allGaps.push(gap);
    }
  }

  // Cap the threshold for sparse pages where most gaps separate cells.
  allGaps.sort((a, b) => a - b);
  const p65 = allGaps[Math.floor(allGaps.length * 0.65)] ?? 0;
  const columnGap = columnGapOverride ?? Math.max(8, Math.min(p65 * 1.2, pageWidth * 0.02));
  const globalColumnGap = globalColumnGapOverride ?? Math.max(columnGap * 0.6, 6);
  const alignTolerance = alignToleranceOverride ?? Math.max(columnGap * 1.5, 15);

  // Build RowInfo
  const rows: RowInfo[] = [];

  for (const rowWords of grouped) {
    const text = rowWords.map((w) => w.text).join(" ");
    const lineWidth =
      rowWords.length > 0
        ? rowWords[rowWords.length - 1].x1 - rowWords[0].x0
        : 0;

    // Use whitespace between boxes. Distances between left edges include
    // the previous word's width and turn ordinary prose into columns.
    const xGroups = [rowWords[0].x0];
    const rowGaps: number[] = [];
    for (let j = 1; j < rowWords.length; j++) {
      const gap = rowWords[j].x0 - rowWords[j - 1].x1;
      if (gap > 0) rowGaps.push(gap);
      if (gap > columnGap) xGroups.push(rowWords[j].x0);
    }
    const gapRange =
      rowGaps.length > 1
        ? Math.max(...rowGaps) - Math.min(...rowGaps)
        : 0;
    const uniformGapThreshold = Math.max(columnGap * 0.25, 10);

    const isParagraph =
      lineWidth > pageWidth * 0.55 &&
      text.length > 60 &&
      (rowWords.length <= 2 || gapRange < uniformGapThreshold);
    const hasPartialNumbering =
      rowWords.length > 0 && PARTIAL_NUMBERING.test(rowWords[0].text);

    rows.push({
      words: rowWords,
      text,
      xGroups,
      isParagraph,
      hasPartialNumbering,
      isTableRow: false,
      alignedCount: 0,
    });
  }

  // Step 3: Detect global column structure.
  // Collect cell starts from table-candidate rows, then use
  // frequency-based filtering to eliminate noise from header rows whose
  // positions can bridge adjacent data columns during clustering.
  const allX0s: number[] = [];
  let contributingRowCount = 0;
  for (const row of rows) {
    if (row.xGroups.length >= 3 && !row.isParagraph && !row.hasPartialNumbering) {
      allX0s.push(...row.xGroups);
      contributingRowCount++;
    }
  }

  // Two-column forms need repeated aligned label/value pairs. Ignore
  // narrow spaces between words and isolated pairs in narrative text.
  if (contributingRowCount < 2) {
    const pairs = rows.filter((row) => row.xGroups.length === 2 &&
      !row.isParagraph && !row.hasPartialNumbering &&
      row.xGroups[1] - row.xGroups[0] >= pageWidth * 0.12);
    if (pairs.length < 3) return null;
    allX0s.length = 0;
    for (const row of pairs) allX0s.push(...row.xGroups);
    contributingRowCount = pairs.length;
  }

  // Filter to x0 positions that appear frequently across rows
  // (data columns repeat in many rows; header noise appears only 1-2 times)
  const positionTolerance = Math.max(yTolerance, 5);
  const minFrequency = Math.max(Math.ceil(contributingRowCount * 0.3), 2);
  const frequentPositions = findFrequentPositions(
    allX0s,
    positionTolerance,
    minFrequency,
  );

  if (frequentPositions.length === 0) return null;

  const globalColumns = clusterPositions(frequentPositions, globalColumnGap);
  if (globalColumns.length < 2 || globalColumns.length > maxColumns) return null;

  // Step 4: Classify rows as table or non-table
  // Require more aligned words when there are many columns — with 17+
  // columns spread across the page, almost any 2-word line will
  // accidentally align with some column position.
  const minAligned = Math.max(2, Math.ceil(globalColumns.length * 0.25));
  for (const row of rows) {
    if (row.isParagraph || row.hasPartialNumbering) continue;

    // Each column can contribute at most one match per row.
    const aligned = new Set<number>();
    for (const x of row.xGroups) {
      let nearest = -1;
      let distance = alignTolerance;
      for (const [i, colX] of globalColumns.entries()) {
        if (Math.abs(x - colX) < distance) {
          nearest = i;
          distance = Math.abs(x - colX);
        }
      }
      if (nearest !== -1) aligned.add(nearest);
    }
    row.alignedCount = aligned.size;
    if (aligned.size >= minAligned) {
      row.isTableRow = true;
    }
  }

  // Step 4b: Fill small gaps between table regions.
  // Sparse sub-header rows (e.g. "2° CAT. L.I.R.") may have too few words
  // to pass the strict threshold but still belong to the table. Promote
  // non-table rows with ≥2 aligned words if they sit between table rows.
  if (minAligned > 2) {
    const maxGap = 3;
    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx];
      if (row.isTableRow || row.isParagraph || row.alignedCount < 2) continue;

      let tableBefore = false;
      for (let j = idx - 1; j >= Math.max(0, idx - maxGap); j--) {
        if (rows[j].isTableRow) { tableBefore = true; break; }
        if (rows[j].isParagraph) break;
      }
      if (!tableBefore) continue;

      let tableAfter = false;
      for (let j = idx + 1; j < Math.min(rows.length, idx + maxGap + 1); j++) {
        if (rows[j].isTableRow) { tableAfter = true; break; }
        if (rows[j].isParagraph) break;
      }

      if (tableAfter) {
        row.isTableRow = true;
      }
    }
  }

  // Side-by-side forms often center their section titles over a pair
  // of columns. Attach those titles to the start of each pair.
  for (let i = 0; i + 2 < rows.length; i++) {
    const header = rows[i];
    const next = rows[i + 1];
    if (header.isTableRow || header.words.length < 2 || header.isParagraph ||
        !next.isTableRow || !rows[i + 2].isTableRow ||
        next.xGroups.length !== header.words.length * 2) continue;
    const centered = header.words.every((word, j) => {
      const left = next.xGroups[j * 2], right = next.xGroups[j * 2 + 1];
      return word.x0 >= left - alignTolerance && word.x0 < right &&
        word.x1 >= right - alignTolerance;
    });
    if (centered) {
      header.words = header.words.map((word, j) => ({ ...word, x0: next.xGroups[j * 2] }));
      header.isTableRow = true;
    }
  }

  // A single aligned line is insufficient evidence of a table.
  for (const [i, row] of rows.entries()) {
    if (!rows[i - 1]?.isTableRow && !rows[i + 1]?.isTableRow) row.isTableRow = false;
  }

  // Step 5: Validate table density
  const totalRows = rows.length;
  const tableRowCount = rows.filter((r) => r.isTableRow).length;
  if (tableRowCount < 2 || tableRowCount / totalRows < minTableDensity) return null;

  // Step 6: Find consecutive table regions and format output
  const output: string[] = [];
  let i = 0;

  while (i < rows.length) {
    if (!rows[i].isTableRow) {
      // Non-table row: plain text
      if (rows[i].text.trim()) {
        output.push(rows[i].text.trim());
      }
      i++;
      continue;
    }

    // Found start of a table region
    const regionStart = i;
    while (i < rows.length && rows[i].isTableRow) {
      i++;
    }

    // Format this table region
    const tableRows = rows.slice(regionStart, i);
    const numCols = globalColumns.length;

    checkLimit(limitsFor(options.limits), "maxTableCells", tableRows.length * numCols);
    const mdRows: string[][] = [];
    const colBuffer = Math.max(globalColumnGap * 0.5, 4);
    for (const row of tableRows) {
      const cells = new Array<string>(numCols).fill("");
      for (const word of row.words) {
        // Assign word to column based on range
        let assignedCol = numCols - 1;
        for (let c = 0; c < numCols - 1; c++) {
          if (word.x0 < globalColumns[c + 1] - colBuffer) {
            assignedCol = c;
            break;
          }
        }
        cells[assignedCol] =
          cells[assignedCol] ? `${cells[assignedCol]} ${word.text}` : word.text;
      }
      mdRows.push(cells);
    }

    output.push("", markdownTable(mergeLogicalRows(mdRows), options.limits), "");
  }

  const result = output.join("\n").trim();
  return result || null;
}

/**
 * Merge physical PDF rows into logical rows when cell content wraps
 * across multiple lines. A new physical row merges into the current
 * buffer if there is no column overlap, or if it is a sparse
 * continuation (fills fewer than half the buffer's columns).
 */
function mergeLogicalRows(mdRows: string[][]): string[][] {
  if (mdRows.length === 0) return [];

  const result: string[][] = [];
  let buffer = mdRows[0].slice();

  for (let i = 1; i < mdRows.length; i++) {
    const row = mdRows[i];
    const bufferFilled = buffer.filter((c) => c !== "").length;
    const newFilled = row.filter((c) => c !== "").length;

    let overlapCount = 0;
    for (let c = 0; c < row.length; c++) {
      if (row[c] !== "" && buffer[c] !== "") overlapCount++;
    }

    // Keep the first data row separate even when most of its cells are empty.
    if (i > 1 && !row[0] && (overlapCount === 0 || newFilled < bufferFilled * 0.5)) {
      // Merge into buffer
      for (let c = 0; c < row.length; c++) {
        if (row[c] !== "") {
          buffer[c] = buffer[c] ? `${buffer[c]} ${row[c]}` : row[c];
        }
      }
    } else {
      // Flush buffer, start new
      result.push(buffer);
      buffer = row.slice();
    }
  }

  result.push(buffer);
  return result;
}

/**
 * Group nearby x0 positions and keep only groups with enough frequency.
 * Returns the median position of each qualifying group.
 */
function findFrequentPositions(
  positions: number[],
  tolerance: number,
  minCount: number,
): number[] {
  if (positions.length === 0) return [];

  const sorted = [...positions].sort((a, b) => a - b);
  const groups: number[][] = [[sorted[0]]];

  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] - sorted[i - 1] > tolerance) {
      groups.push([sorted[i]]);
    } else {
      groups[groups.length - 1].push(sorted[i]);
    }
  }

  return groups
    .filter((g) => g.length >= minCount)
    .map((g) => g[Math.floor(g.length / 2)]); // use median for stability
}

function clusterPositions(positions: number[], gap: number): number[] {
  if (positions.length === 0) return [];

  const sorted = [...positions].sort((a, b) => a - b);
  const clusters: number[] = [sorted[0]];

  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] - sorted[i - 1] > gap) {
      clusters.push(sorted[i]);
    }
  }

  return clusters;
}

/**
 * Post-process text to merge MasterFormat partial numbering lines.
 * Lines like ".1" followed by text on the next line get merged.
 */
export function mergeMasterFormatNumbering(text: string): string {
  const lines = text.split("\n");
  const result: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    if (PARTIAL_NUMBERING.test(lines[i].trim())) {
      // Look ahead for the next non-empty line
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === "") j++;
      if (j < lines.length) {
        result.push(`${lines[i].trim()} ${lines[j].trim()}`);
        i = j; // Skip the merged line
      } else {
        result.push(lines[i]);
      }
    } else {
      result.push(lines[i]);
    }
  }

  return result.join("\n");
}
