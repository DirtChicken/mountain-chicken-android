import { cleanFragments, simplifyMesh } from "./simplify.js";
import { atlasFromImage } from "./texture.js";

const MAX_VERTICES = 65000;
export const MAX_TRIANGLES = 400_000;

export type ObjMesh = {
  positions: number[];
  uvs: number[];
  faces: number[];
};

export function parseObj(text: string): ObjMesh {
  const positions: number[][] = [];
  const uvs: number[][] = [];
  const outPositions: number[] = [];
  const outUvs: number[] = [];
  const faces: number[] = [];
  const weld = new Map<string, number>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("v ")) {
      const [, x, y, z] = line.split(/\s+/);
      positions.push([Number(x), Number(y), Number(z)]);
    } else if (line.startsWith("vt ")) {
      const [, u, v] = line.split(/\s+/);
      uvs.push([Number(u), Number(v)]);
    } else if (line.startsWith("f ")) {
      const corners = line.split(/\s+/).slice(1);
      if (corners.length < 3) continue;
      const ids = corners.map((corner) => {
        const [v, vt] = corner.split("/");
        const key = `${v}/${vt ?? ""}`;
        const known = weld.get(key);
        if (known != null) return known;
        const position = positions[Number(v) - 1];
        const uv = vt ? uvs[Number(vt) - 1] : [0, 0];
        if (!position) return -1;
        const index = outPositions.length / 3;
        outPositions.push(position[0], position[1], position[2]);
        // OBJ v is bottom-up. glTF TEXCOORD_0 is top-down.
        outUvs.push(uv?.[0] ?? 0, 1 - (uv?.[1] ?? 0));
        weld.set(key, index);
        return index;
      });
      for (let i = 1; i < ids.length - 1; i++) {
        if (ids[0] < 0 || ids[i] < 0 || ids[i + 1] < 0) continue;
        faces.push(ids[0], ids[i], ids[i + 1]);
      }
    }
  }
  return { positions: outPositions, uvs: outUvs, faces };
}

/** Snap cracks, drop islands, collapse edges, then drop anything the collapse split off. Runs before the 16-bit split. */
export function decimateMesh(mesh: ObjMesh, maxTriangles = MAX_TRIANGLES): ObjMesh {
  const cleaned = cleanFragments(mesh).mesh;
  const simplified = cleaned.faces.length / 3 <= maxTriangles ? cleaned : simplifyMesh(cleaned, maxTriangles);
  const settled = cleanFragments(simplified.faces.length >= 3 ? simplified : cleaned).mesh;
  return settled.faces.length >= 3 ? settled : cleaned;
}

export type CropBounds = { center: [number, number, number]; radius: number };

/**
 * Keep the rock and a thin slab under it. OBJ from the geo model is easting, northing, altitude.
 * Far walls fall outside the cylinder. Ground well below the rock's own base is dropped.
 */
export function cropToObject(mesh: ObjMesh, bounds: CropBounds): ObjMesh {
  const [cx, cy, cz] = bounds.center;
  const radius = bounds.radius;
  if (!(radius > 0)) return mesh;
  const count = mesh.positions.length / 3;
  const inside: number[] = [];
  for (let i = 0; i < count; i++) {
    const dx = mesh.positions[i * 3] - cx;
    const dy = mesh.positions[i * 3 + 1] - cy;
    if (dx * dx + dy * dy <= radius * radius) inside.push(mesh.positions[i * 3 + 2]);
  }
  if (inside.length < 3) return mesh;
  inside.sort((a, b) => a - b);
  const lowest = inside[0];
  const aboveFloor = inside.find((value) => value > lowest + 0.08);
  const base = aboveFloor ?? inside[Math.min(inside.length - 1, Math.floor(inside.length * 0.2))];
  const floor = base - 0.04;
  const ceiling = cz + radius;
  const kept: number[] = [];
  for (let i = 0; i < mesh.faces.length; i += 3) {
    const ids = [mesh.faces[i], mesh.faces[i + 1], mesh.faces[i + 2]];
    let x = 0;
    let y = 0;
    let z = 0;
    for (const id of ids) {
      x += mesh.positions[id * 3];
      y += mesh.positions[id * 3 + 1];
      z += mesh.positions[id * 3 + 2];
    }
    x /= 3;
    y /= 3;
    z /= 3;
    const horizontal = (x - cx) * (x - cx) + (y - cy) * (y - cy);
    if (horizontal <= radius * radius && z >= floor && z <= ceiling) kept.push(ids[0], ids[1], ids[2]);
  }
  if (kept.length < 3) return mesh;
  return compactMesh({ positions: mesh.positions, uvs: mesh.uvs, faces: kept });
}

function compactMesh(mesh: ObjMesh): ObjMesh {
  const map = new Map<number, number>();
  const positions: number[] = [];
  const uvs: number[] = [];
  const faces: number[] = [];
  for (const index of mesh.faces) {
    let next = map.get(index);
    if (next == null) {
      next = map.size;
      map.set(index, next);
      positions.push(mesh.positions[index * 3], mesh.positions[index * 3 + 1], mesh.positions[index * 3 + 2]);
      uvs.push(mesh.uvs[index * 2] ?? 0, mesh.uvs[index * 2 + 1] ?? 0);
    }
    faces.push(next);
  }
  return { positions, uvs, faces };
}

export type MeshPart = { positions: Float32Array; uvs: Float32Array; indices: Uint16Array };

/** Split so every draw uses 16-bit indices. */
export function splitMesh(mesh: ObjMesh, maxVertices = MAX_VERTICES): MeshPart[] {
  const parts: MeshPart[] = [];
  let map = new Map<number, number>();
  let positions: number[] = [];
  let uvs: number[] = [];
  let indices: number[] = [];
  const flush = () => {
    if (!indices.length) return;
    parts.push({
      positions: Float32Array.from(positions),
      uvs: Float32Array.from(uvs),
      indices: Uint16Array.from(indices),
    });
    map = new Map();
    positions = [];
    uvs = [];
    indices = [];
  };
  for (let i = 0; i < mesh.faces.length; i += 3) {
    const tri = [mesh.faces[i], mesh.faces[i + 1], mesh.faces[i + 2]];
    const extra = tri.filter((index) => !map.has(index)).length;
    if (map.size + extra > maxVertices) flush();
    for (const index of tri) {
      let local = map.get(index);
      if (local == null) {
        local = map.size;
        map.set(index, local);
        positions.push(mesh.positions[index * 3], mesh.positions[index * 3 + 1], mesh.positions[index * 3 + 2]);
        uvs.push(mesh.uvs[index * 2] ?? 0, mesh.uvs[index * 2 + 1] ?? 0);
      }
      indices.push(local);
    }
  }
  flush();
  return parts;
}

export function meshToGlb(parts: MeshPart[], jpeg: Uint8Array | null): Uint8Array {
  const bins: Uint8Array[] = [];
  const views: { buffer: number; byteOffset: number; byteLength: number }[] = [];
  const accessors: Record<string, unknown>[] = [];
  const primitives: Record<string, unknown>[] = [];
  let cursor = 0;
  const push = (bytes: Uint8Array) => {
    const offset = cursor;
    bins.push(bytes);
    const pad = (4 - (bytes.length % 4)) % 4;
    if (pad) bins.push(new Uint8Array(pad));
    cursor += bytes.length + pad;
    views.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length });
    return views.length - 1;
  };
  for (const part of parts) {
    const count = part.positions.length / 3;
    let min = [Infinity, Infinity, Infinity];
    let max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < count; i++) {
      for (let axis = 0; axis < 3; axis++) {
        const value = part.positions[i * 3 + axis];
        min[axis] = Math.min(min[axis], value);
        max[axis] = Math.max(max[axis], value);
      }
    }
    const normals = vertexNormals(part.positions, part.indices);
    const positionView = push(new Uint8Array(part.positions.buffer));
    const normalView = push(new Uint8Array(normals.buffer));
    const uvView = push(new Uint8Array(part.uvs.buffer));
    const indexView = push(new Uint8Array(part.indices.buffer));
    const positionAccessor = accessors.length;
    accessors.push({ bufferView: positionView, componentType: 5126, count, type: "VEC3", min, max });
    accessors.push({ bufferView: normalView, componentType: 5126, count, type: "VEC3" });
    accessors.push({ bufferView: uvView, componentType: 5126, count, type: "VEC2" });
    accessors.push({ bufferView: indexView, componentType: 5123, count: part.indices.length, type: "SCALAR" });
    primitives.push({
      attributes: { POSITION: positionAccessor, NORMAL: positionAccessor + 1, TEXCOORD_0: positionAccessor + 2 },
      indices: positionAccessor + 3,
      material: 0,
    });
  }
  let imageView = -1;
  if (jpeg && jpeg.length) imageView = push(jpeg);
  const bin = new Uint8Array(cursor);
  let at = 0;
  for (const chunk of bins) {
    bin.set(chunk, at);
    at += chunk.length;
  }
  const json = {
    asset: { version: "2.0", generator: "mountain-chicken-gateway" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives }],
    materials: [jpeg ? {
      pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 1 },
    } : { pbrMetallicRoughness: { baseColorFactor: [0.72, 0.62, 0.45, 1], metallicFactor: 0, roughnessFactor: 1 } }],
    textures: jpeg ? [{ source: 0 }] : [],
    images: jpeg && imageView >= 0 ? [{ mimeType: "image/jpeg", bufferView: imageView }] : [],
    buffers: [{ byteLength: bin.length }],
    bufferViews: views,
    accessors,
  };
  const jsonText = JSON.stringify(json);
  const jsonBytes = align4(Buffer.byteLength(jsonText));
  const jsonChunk = Buffer.alloc(jsonBytes, 0x20);
  jsonChunk.write(jsonText);
  const total = 12 + 8 + jsonBytes + 8 + bin.length;
  const glb = Buffer.alloc(total);
  glb.writeUInt32LE(0x46546c67, 0);
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(total, 8);
  glb.writeUInt32LE(jsonBytes, 12);
  glb.writeUInt32LE(0x4e4f534a, 16);
  jsonChunk.copy(glb, 20);
  const binStart = 20 + jsonBytes;
  glb.writeUInt32LE(bin.length, binStart);
  glb.writeUInt32LE(0x004e4942, binStart + 4);
  Buffer.from(bin.buffer, bin.byteOffset, bin.byteLength).copy(glb, binStart + 8);
  return Uint8Array.from(glb);
}

export type GlbBuild = {
  glb: Uint8Array;
  triangles: number;
  vertices: number;
  parts: number;
  textureWidth: number;
  textureHeight: number;
  textureBytes: number;
};

export function buildTexturedGlb(objText: string, image: Uint8Array | null, maxVertices = MAX_VERTICES, maxAtlas = 8192, bounds?: CropBounds | null): GlbBuild {
  const parsed = parseObj(objText);
  const cropped = bounds ? cropToObject(parsed, bounds) : parsed;
  const mesh = decimateMesh(cropped);
  const atlas = image && image.length ? atlasFromImage(image, maxAtlas) : null;
  const parts = splitMesh(mesh, maxVertices);
  return {
    glb: meshToGlb(parts, atlas ? atlas.bytes : null),
    triangles: mesh.faces.length / 3,
    vertices: parts.reduce((sum, part) => sum + part.positions.length / 3, 0),
    parts: parts.length,
    textureWidth: atlas?.width ?? 0,
    textureHeight: atlas?.height ?? 0,
    textureBytes: atlas?.bytes.length ?? 0,
  };
}

export function objToGlb(objText: string, jpeg: Uint8Array | null, maxVertices = MAX_VERTICES): Uint8Array {
  return buildTexturedGlb(objText, jpeg, maxVertices).glb;
}

function vertexNormals(positions: Float32Array, indices: Uint16Array): Float32Array {
  const normals = new Float32Array(positions.length);
  for (let index = 0; index < indices.length; index += 3) {
    const a = indices[index] * 3;
    const b = indices[index + 1] * 3;
    const c = indices[index + 2] * 3;
    const ux = positions[b] - positions[a];
    const uy = positions[b + 1] - positions[a + 1];
    const uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a];
    const vy = positions[c + 1] - positions[a + 1];
    const vz = positions[c + 2] - positions[a + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    for (const corner of [a, b, c]) {
      normals[corner] += nx;
      normals[corner + 1] += ny;
      normals[corner + 2] += nz;
    }
  }
  for (let index = 0; index < normals.length; index += 3) {
    const length = Math.hypot(normals[index], normals[index + 1], normals[index + 2]);
    if (length < 1e-12) {
      normals[index + 1] = 1;
      continue;
    }
    normals[index] /= length;
    normals[index + 1] /= length;
    normals[index + 2] /= length;
  }
  return normals;
}

function align4(value: number): number {
  return (value + 3) & ~3;
}
