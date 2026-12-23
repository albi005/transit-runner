import { closeSync, createReadStream, openSync, readSync, statSync } from "node:fs";
import { createInflateRaw } from "node:zlib";

export interface ZipEntryInfo {
  readonly name: string;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

/**
 * Pure Node/Bun zero-dependency ZIP Central Directory parser.
 * Allows seeking straight to any single entry (e.g. stop_times.txt) and streaming
 * it through zlib.createInflateRaw() without buffering 500MB in RAM or calling unzip.
 */
export function readZipDirectory(zipPath: string): Map<string, ZipEntryInfo> {
  const size = statSync(zipPath).size;
  const fd = openSync(zipPath, "r");
  try {
    const tailLen = Math.min(size, 65557);
    const tail = Buffer.allocUnsafe(tailLen);
    readSync(fd, tail, 0, tailLen, size - tailLen);

    let eocdPos = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD_SIG) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos === -1) {
      throw new Error(`Invalid ZIP archive (missing EOCD): ${zipPath}`);
    }

    const totalEntries = tail.readUInt16LE(eocdPos + 10);
    const cdSize = tail.readUInt32LE(eocdPos + 12);
    const cdOffset = tail.readUInt32LE(eocdPos + 16);

    const cdBuf = Buffer.allocUnsafe(cdSize);
    readSync(fd, cdBuf, 0, cdSize, cdOffset);

    const entries = new Map<string, ZipEntryInfo>();
    let p = 0;
    for (let idx = 0; idx < totalEntries && p + 46 <= cdSize; idx++) {
      if (cdBuf.readUInt32LE(p) !== CD_SIG) break;
      const compressionMethod = cdBuf.readUInt16LE(p + 10);
      const compressedSize = cdBuf.readUInt32LE(p + 20);
      const uncompressedSize = cdBuf.readUInt32LE(p + 24);
      const nameLen = cdBuf.readUInt16LE(p + 28);
      const extraLen = cdBuf.readUInt16LE(p + 30);
      const commentLen = cdBuf.readUInt16LE(p + 32);
      const localHeaderOffset = cdBuf.readUInt32LE(p + 42);
      const name = cdBuf.subarray(p + 46, p + 46 + nameLen).toString("utf8");

      entries.set(name, {
        name,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
      p += 46 + nameLen + extraLen + commentLen;
    }

    return entries;
  } finally {
    closeSync(fd);
  }
}

function resolveDataStartOffset(zipPath: string, entry: ZipEntryInfo): number {
  const fd = openSync(zipPath, "r");
  try {
    const hdr = Buffer.allocUnsafe(30);
    readSync(fd, hdr, 0, 30, entry.localHeaderOffset);
    if (hdr.readUInt32LE(0) !== LFH_SIG) {
      throw new Error(`Invalid ZIP local file header for ${entry.name}`);
    }
    const nameLen = hdr.readUInt16LE(26);
    const extraLen = hdr.readUInt16LE(28);
    return entry.localHeaderOffset + 30 + nameLen + extraLen;
  } finally {
    closeSync(fd);
  }
}

/**
 * Streams a single text file inside a ZIP archive line-by-line with minimal RAM footprint.
 */
export async function streamZipLines(
  zipPath: string,
  entries: ReadonlyMap<string, ZipEntryInfo>,
  entryName: string,
  onLine: (line: string, lineIndex: number) => void,
): Promise<number> {
  const entry = entries.get(entryName);
  if (!entry) return 0;

  const dataStart = resolveDataStartOffset(zipPath, entry);
  const dataEnd = dataStart + entry.compressedSize - 1;
  if (entry.compressedSize === 0) return 0;

  const rawStream = createReadStream(zipPath, {
    start: dataStart,
    end: dataEnd,
    highWaterMark: 256 * 1024,
  });

  const source: NodeJS.ReadableStream =
    entry.compressionMethod === 0
      ? rawStream
      : entry.compressionMethod === 8
        ? rawStream.pipe(createInflateRaw({ chunkSize: 256 * 1024 }))
        : (() => {
            rawStream.destroy();
            throw new Error(
              `Unsupported ZIP compression method ${entry.compressionMethod} for ${entryName}`,
            );
          })();

  return await new Promise<number>((resolve, reject) => {
    let leftover = "";
    let lineIdx = 0;

    source.on("data", (chunk: Buffer | string) => {
      const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let start = 0;
      let nl = str.indexOf("\n", start);
      while (nl !== -1) {
        let line = start === 0 ? leftover + str.slice(0, nl) : str.slice(start, nl);
        if (start === 0) leftover = "";
        if (line.endsWith("\r")) line = line.slice(0, -1);
        onLine(line, lineIdx++);
        start = nl + 1;
        nl = str.indexOf("\n", start);
      }
      leftover = start === 0 ? leftover + str : str.slice(start);
    });

    source.on("end", () => {
      if (leftover.length > 0) {
        const line = leftover.endsWith("\r") ? leftover.slice(0, -1) : leftover;
        onLine(line, lineIdx++);
      }
      resolve(lineIdx);
    });

    source.on("error", reject);
    rawStream.on("error", reject);
  });
}

/**
 * Parses a single RFC-4180 CSV line cleanly (fast path when no quotes present).
 */
export function parseCsvLine(line: string): string[] {
  if (!line.includes('"')) {
    return line.split(",");
  }
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charCodeAt(i);
    if (inQuotes) {
      if (ch === 34) {
        if (i + 1 < line.length && line.charCodeAt(i + 1) === 34) {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += line[i];
      }
    } else if (ch === 34) {
      inQuotes = true;
    } else if (ch === 44) {
      fields.push(cur);
      cur = "";
    } else {
      cur += line[i];
    }
  }
  fields.push(cur);
  return fields;
}
