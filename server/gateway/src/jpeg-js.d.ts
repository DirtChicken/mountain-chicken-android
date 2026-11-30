declare module "jpeg-js" {
  export function decode(
    jpeg: Uint8Array | Buffer,
    opts?: { useTArray?: boolean; formatAsRGBA?: boolean; tolerantDecoding?: boolean },
  ): { width: number; height: number; data: Uint8Array };
  export function encode(
    image: { data: Uint8Array; width: number; height: number },
    quality?: number,
  ): { data: Uint8Array | Buffer; width: number; height: number };
}
