import { once } from "node:events";
import type { Readable } from "node:stream";
import yauzl from "yauzl";
import JSZip from "jszip";
import { checkLimit, type ResourceLimits } from "./limits.js";

// Read only the central directory until a converter requests file contents.
export async function* archiveEntries(input: Buffer, limits: ResourceLimits) {
  checkLimit(limits, "maxInputBytes", input.length);
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.fromBuffer(input, { lazyEntries: true, validateEntrySizes: true },
      (err, file) => err ? reject(err) : resolve(file)),
  );
  try {
    checkLimit(limits, "maxArchiveEntries", zip.entryCount);
    for (let i = 0; i < zip.entryCount; i++) {
      const next = once(zip, "entry");
      zip.readEntry();
      const [entry] = await next as [yauzl.Entry];
      yield { zip, entry };
    }
  } finally {
    zip.close();
  }
}

// Pass only verified members to the Office parsers. Read one at a time so a
// malformed size declaration cannot force an unbounded inflate in JSZip.
export async function officeArchive(input: Buffer, limits: ResourceLimits): Promise<JSZip> {
  const result = new JSZip();
  let total = 0;
  for await (const { zip, entry } of archiveEntries(input, limits)) {
    const size = entry.uncompressedSize;
    checkLimit(limits, "maxMemberBytes", size);
    checkLimit(limits, "maxArchiveBytes", total + size);
    checkLimit(limits, "maxCompressionRatio", size / Math.max(1, entry.compressedSize));
    if (entry.fileName.endsWith("/")) continue;
    const stream = await new Promise<Readable>((resolve, reject) =>
      zip.openReadStream(entry, (err, stream) => err ? reject(err) : resolve(stream)),
    );
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of stream) {
      bytes += chunk.length;
      checkLimit(limits, "maxMemberBytes", bytes);
      checkLimit(limits, "maxArchiveBytes", total + bytes);
      chunks.push(chunk);
    }
    total += bytes;
    result.file(entry.fileName, Buffer.concat(chunks, bytes), { createFolders: false });
  }
  return result;
}
