import { decode, encode } from "jpeg-js";

export const MAX_ATLAS = 4096;

export type Atlas = { bytes: Uint8Array; width: number; height: number };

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
