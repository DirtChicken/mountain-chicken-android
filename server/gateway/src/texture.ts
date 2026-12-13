import { inflateSync } from "node:zlib";
import { decode, encode } from "jpeg-js";

export const MAX_ATLAS = 8192;

export type Atlas = { bytes: Uint8Array; width: number; height: number };

/** JPEG or PNG atlas, always returned as JPEG at or under 4096 on a side. */
export function atlasFromImage(bytes: Uint8Array, maxSide = MAX_ATLAS): Atlas {
  if (isPng(bytes)) {
    const image = decodePng(bytes);
    return jpegFromRgba(image.data, image.width, image.height, maxSide);
  }
  const atlas = fitAtlas(bytes, maxSide);
  if (!atlas.width || !atlas.height) throw new Error("The texture atlas is not a readable JPEG or PNG");
  return atlas;
}

/** Keep the photo atlas at or under 4096 on a side and recompress oversized JPEGs. */
export function fitAtlas(jpeg: Uint8Array, maxSide = MAX_ATLAS): Atlas {
  const header = jpegSize(jpeg);
  try {
    const decoded = decode(jpeg, { useTArray: true, formatAsRGBA: true, tolerantDecoding: true });
    const width = decoded.width;
    const height = decoded.height;
    const data = decoded.data instanceof Uint8Array ? decoded.data : Uint8Array.from(decoded.data);
    const scale = Math.min(1, maxSide / Math.max(width, height));
    if (scale === 1 && jpeg.length <= 6_000_000) return { bytes: jpeg, width, height };
    const nextWidth = Math.max(1, Math.round(width * scale));
    const nextHeight = Math.max(1, Math.round(height * scale));
    const pixels = scale === 1 ? data : boxDownsample(data, width, height, nextWidth, nextHeight);
    const encoded = encode({ data: pixels, width: nextWidth, height: nextHeight }, 82);
    const bytes = encoded.data instanceof Uint8Array ? encoded.data : Uint8Array.from(encoded.data);
    return { bytes, width: nextWidth, height: nextHeight };
  } catch {
    return { bytes: jpeg, width: header?.width ?? 0, height: header?.height ?? 0 };
  }
}

export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 8 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return {
        height: (bytes[offset + 5] << 8) | bytes[offset + 6],
        width: (bytes[offset + 7] << 8) | bytes[offset + 8],
      };
    }
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 2) break;
    offset += 2 + length;
  }
  return null;
}

function isPng(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
}

export function decodePng(bytes: Uint8Array): { width: number; height: number; data: Uint8Array } {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!isPng(view)) throw new Error("Texture is not a PNG");
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  const idat: Buffer[] = [];
  while (offset + 8 <= view.length) {
    const length = view.readUInt32BE(offset);
    const type = view.toString("ascii", offset + 4, offset + 8);
    const data = view.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const depth = data[8];
      colorType = data[9];
      if (depth !== 8 || data[12] !== 0) throw new Error("Only 8-bit non-interlaced PNG atlases are supported");
      if (colorType !== 0 && colorType !== 2 && colorType !== 6) throw new Error(`PNG color type ${colorType} is not supported`);
    } else if (type === "IDAT") {
      idat.push(Buffer.from(data));
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  if (!width || !height || !idat.length) throw new Error("PNG atlas is missing its image data");
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  let previous = new Uint8Array(stride);
  let cursor = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[cursor];
    cursor += 1;
    const scan = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) scan[x] = raw[cursor + x];
    cursor += stride;
    unfilter(filter, scan, previous, channels);
    for (let x = 0; x < width; x++) {
      const source = x * channels;
      const dest = (y * width + x) * 4;
      if (channels === 4) {
        rgba.set(scan.subarray(source, source + 4), dest);
      } else if (channels === 3) {
        rgba[dest] = scan[source];
        rgba[dest + 1] = scan[source + 1];
        rgba[dest + 2] = scan[source + 2];
        rgba[dest + 3] = 255;
      } else {
        rgba[dest] = rgba[dest + 1] = rgba[dest + 2] = scan[source];
        rgba[dest + 3] = 255;
      }
    }
    previous = scan;
  }
  return { width, height, data: rgba };
}

function unfilter(filter: number, scan: Uint8Array, previous: Uint8Array, channels: number): void {
  for (let i = 0; i < scan.length; i++) {
    const left = i >= channels ? scan[i - channels] : 0;
    const up = previous[i] ?? 0;
    const upLeft = i >= channels ? previous[i - channels] ?? 0 : 0;
    if (filter === 1) scan[i] = (scan[i] + left) & 255;
    else if (filter === 2) scan[i] = (scan[i] + up) & 255;
    else if (filter === 3) scan[i] = (scan[i] + Math.floor((left + up) / 2)) & 255;
    else if (filter === 4) scan[i] = (scan[i] + paeth(left, up, upLeft)) & 255;
    else if (filter !== 0) throw new Error(`PNG filter ${filter} is not supported`);
  }
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const leftDistance = Math.abs(estimate - left);
  const upDistance = Math.abs(estimate - up);
  const upLeftDistance = Math.abs(estimate - upLeft);
  if (leftDistance <= upDistance && leftDistance <= upLeftDistance) return left;
  if (upDistance <= upLeftDistance) return up;
  return upLeft;
}

function jpegFromRgba(data: Uint8Array, width: number, height: number, maxSide: number): Atlas {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  const nextWidth = Math.max(1, Math.round(width * scale));
  const nextHeight = Math.max(1, Math.round(height * scale));
  const pixels = scale === 1 ? data : boxDownsample(data, width, height, nextWidth, nextHeight);
  const encoded = encode({ data: pixels, width: nextWidth, height: nextHeight }, 82);
  const bytes = encoded.data instanceof Uint8Array ? encoded.data : Uint8Array.from(encoded.data);
  return { bytes, width: nextWidth, height: nextHeight };
}

function boxDownsample(src: Uint8Array, sw: number, sh: number, dw: number, dh: number): Uint8Array {
  const out = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor((y * sh) / dh);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * sh) / dh));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor((x * sw) / dw);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * sw) / dw));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const pixel = (yy * sw + xx) * 4;
          r += src[pixel];
          g += src[pixel + 1];
          b += src[pixel + 2];
          a += src[pixel + 3];
          n += 1;
        }
      }
      const at = (y * dw + x) * 4;
      out[at] = r / n;
      out[at + 1] = g / n;
      out[at + 2] = b / n;
      out[at + 3] = a / n;
    }
  }
  return out;
}
