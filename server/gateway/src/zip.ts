import { inflateRawSync } from "node:zlib";

export function unzip(bytes: Buffer): Map<string, Buffer> {
  const central = unzipCentral(bytes);
  if (central.size) return central;
  return unzipLocal(bytes);
}

function unzipCentral(bytes: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const end = findEocd(bytes);
  if (!end) return files;
  let offset = end.centralOffset;
  for (let index = 0; index < end.count && offset + 46 <= bytes.length; index++) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) break;
    const method = bytes.readUInt16LE(offset + 10);
    const compressed = bytes.readUInt32LE(offset + 20);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const localOffset = bytes.readUInt32LE(offset + 42);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    offset += 46 + nameLength + extraLength + commentLength;
    if (!name || name.endsWith("/") || localOffset + 30 > bytes.length) continue;
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const data = bytes.subarray(start, start + compressed);
    if (method === 0) files.set(name, Buffer.from(data));
    else if (method === 8) files.set(name, inflateRawSync(data));
  }
  return files;
}

function findEocd(bytes: Buffer): { count: number; centralOffset: number } | null {
  const min = Math.max(0, bytes.length - 22 - 65535);
  for (let offset = bytes.length - 22; offset >= min; offset--) {
    if (bytes.readUInt32LE(offset) !== 0x06054b50) continue;
    const centralOffset = bytes.readUInt32LE(offset + 16);
    if (centralOffset === 0xffffffff) return null;
    return { count: bytes.readUInt16LE(offset + 10), centralOffset };
  }
  return null;
}

function unzipLocal(bytes: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 30 < bytes.length && bytes.readUInt32LE(offset) === 0x04034b50) {
    const method = bytes.readUInt16LE(offset + 8);
    const compressed = bytes.readUInt32LE(offset + 18);
    const nameLength = bytes.readUInt16LE(offset + 26);
    const extraLength = bytes.readUInt16LE(offset + 28);
    const name = bytes.subarray(offset + 30, offset + 30 + nameLength).toString("utf8");
    const start = offset + 30 + nameLength + extraLength;
    const data = bytes.subarray(start, start + compressed);
    if (!name.endsWith("/")) {
      if (method === 0) files.set(name, Buffer.from(data));
      else if (method === 8) files.set(name, inflateRawSync(data));
    }
    offset = start + compressed;
  }
  return files;
}

export function findText(files: Map<string, Buffer>, suffix: string): string | null {
  for (const [name, bytes] of files) {
    if (name.endsWith(suffix)) return bytes.toString("utf8");
  }
  return null;
}

export function findBytes(files: Map<string, Buffer>, suffix: string): Buffer | null {
  for (const [name, bytes] of files) {
    if (name.toLowerCase().endsWith(suffix)) return bytes;
  }
  return null;
}

/** Prefer the textured model and its atlas over the untextured mesh in the same zip. */
export function pickBuffer(
  files: Map<string, Buffer>,
  accept: (name: string) => boolean,
  rank: (name: string, bytes: Buffer) => number,
): Buffer | null {
  let best: Buffer | null = null;
  let score = -Infinity;
  for (const [name, bytes] of files) {
    if (!accept(name)) continue;
    const next = rank(name, bytes);
    if (next >= score) {
      score = next;
      best = bytes;
    }
  }
  return best;
}
