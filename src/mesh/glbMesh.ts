import type { SurfaceMesh } from "./types";

type GlbJson = {
  accessors?: {
    bufferView?: number;
    byteOffset?: number;
    componentType?: number;
    count?: number;
    type?: string;
  }[];
  bufferViews?: { byteOffset?: number; byteLength?: number }[];
  meshes?: { primitives?: { attributes?: { POSITION?: number }; indices?: number }[] }[];
};

/** Positions and triangles from a GLB, in the file's coordinates. Used to plot on the detailed mesh. */
export function surfaceFromGlb(glb: Uint8Array): SurfaceMesh | null {
  if (glb.length < 28) return null;
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67) return null;
  const jsonLength = view.getUint32(12, true);
  const jsonStart = 20;
  const binStart = jsonStart + jsonLength + 8;
  if (binStart > glb.length) return null;
  let json: GlbJson;
  try {
    json = JSON.parse(new TextDecoder().decode(glb.subarray(jsonStart, jsonStart + jsonLength))) as GlbJson;
  } catch {
    return null;
  }
  const bin = glb.subarray(binStart);
  const positions: number[] = [];
  const indices: number[] = [];
  const min = { x: Infinity, y: Infinity, z: Infinity };
  const max = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (const mesh of json.meshes ?? []) {
    for (const primitive of mesh.primitives ?? []) {
      const positionIndex = primitive.attributes?.POSITION;
      if (positionIndex == null) continue;
      const base = positions.length / 3;
      if (!readVec3(json, bin, positionIndex, positions, min, max)) continue;
      if (primitive.indices == null) {
        const count = json.accessors?.[positionIndex]?.count ?? 0;
        for (let i = 0; i < count; i++) indices.push(base + i);
      } else {
        readIndices(json, bin, primitive.indices, indices, base);
      }
    }
  }
  if (indices.length < 3 || !Number.isFinite(min.x)) return null;
  return {
    positions: Float32Array.from(positions),
    normals: new Float32Array(positions.length),
    indices: Uint32Array.from(indices),
    bounds: { min, max },
  };
}

function accessorBytes(json: GlbJson, bin: Uint8Array, index: number): { view: DataView; count: number; componentType: number } | null {
  const accessor = json.accessors?.[index];
  const bufferView = accessor?.bufferView == null ? null : json.bufferViews?.[accessor.bufferView];
  if (!accessor || !bufferView || !accessor.count || !accessor.componentType) return null;
  const offset = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const stride = accessor.type === "VEC3" ? 12 : accessor.componentType === 5125 ? 4 : 2;
  const end = offset + accessor.count * stride;
  if (offset < 0 || end > bin.length) return null;
  return {
    view: new DataView(bin.buffer, bin.byteOffset + offset, accessor.count * stride),
    count: accessor.count,
    componentType: accessor.componentType,
  };
}

function readVec3(
  json: GlbJson,
  bin: Uint8Array,
  index: number,
  positions: number[],
  min: { x: number; y: number; z: number },
  max: { x: number; y: number; z: number },
): boolean {
  const bytes = accessorBytes(json, bin, index);
  if (!bytes || bytes.componentType !== 5126) return false;
  for (let i = 0; i < bytes.count; i++) {
    const x = bytes.view.getFloat32(i * 12, true);
    const y = bytes.view.getFloat32(i * 12 + 4, true);
    const z = bytes.view.getFloat32(i * 12 + 8, true);
    positions.push(x, y, z);
    min.x = Math.min(min.x, x);
    min.y = Math.min(min.y, y);
    min.z = Math.min(min.z, z);
    max.x = Math.max(max.x, x);
    max.y = Math.max(max.y, y);
    max.z = Math.max(max.z, z);
  }
  return true;
}

function readIndices(json: GlbJson, bin: Uint8Array, index: number, indices: number[], base: number): void {
  const bytes = accessorBytes(json, bin, index);
  if (!bytes) return;
  for (let i = 0; i < bytes.count; i++) {
    const value = bytes.componentType === 5125 ? bytes.view.getUint32(i * 4, true) : bytes.view.getUint16(i * 2, true);
    indices.push(base + value);
  }
}
