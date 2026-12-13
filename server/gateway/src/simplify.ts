type Surface = { positions: number[]; uvs: number[]; faces: number[] };

/**
 * Edge-collapse simplification. Each collapse contracts one existing edge onto
 * one endpoint, so a connected surface stays one piece and each corner keeps
 * its own UV. Borders and UV seams are left alone.
 */
export function simplifyMesh(mesh: Surface, targetTriangles: number): Surface {
  const faceCount = mesh.faces.length / 3;
  if (faceCount <= targetTriangles || faceCount < 1) return mesh;
  const vertexCount = mesh.positions.length / 3;
  const px = Float64Array.from(mesh.positions.filter((_, index) => index % 3 === 0));
  const py = Float64Array.from(mesh.positions.filter((_, index) => index % 3 === 1));
  const pz = Float64Array.from(mesh.positions.filter((_, index) => index % 3 === 2));
  const tu = Float64Array.from({ length: vertexCount }, (_, index) => mesh.uvs[index * 2] ?? 0);
  const tv = Float64Array.from({ length: vertexCount }, (_, index) => mesh.uvs[index * 2 + 1] ?? 0);
  const f0 = new Int32Array(faceCount);
  const f1 = new Int32Array(faceCount);
  const f2 = new Int32Array(faceCount);
  for (let face = 0; face < faceCount; face++) {
    f0[face] = mesh.faces[face * 3];
    f1[face] = mesh.faces[face * 3 + 1];
    f2[face] = mesh.faces[face * 3 + 2];
  }
  const alive = new Uint8Array(faceCount).fill(1);
  const quadrics = new Float64Array(vertexCount * 10);
  const adj: number[][] = Array.from({ length: vertexCount }, () => []);
  for (let face = 0; face < faceCount; face++) {
    const a = f0[face];
    const b = f1[face];
    const c = f2[face];
    adj[a].push(face);
    adj[b].push(face);
    adj[c].push(face);
    addFaceQuadric(quadrics, px, py, pz, a, b, c);
  }
  const gen = new Uint32Array(vertexCount);
  const heap = new Heap();
  for (let face = 0; face < faceCount; face++) {
    consider(f0[face], f1[face]);
    consider(f1[face], f2[face]);
    consider(f2[face], f0[face]);
  }
  let remaining = faceCount;

  function consider(a: number, b: number): void {
    if (a === b) return;
    const placed = placement(a, b);
    if (!placed) return;
    heap.push({ cost: placed.cost, remove: placed.remove, keep: placed.keep, stamp: gen[a] + gen[b] });
  }

  function placement(a: number, b: number): { remove: number; keep: number; cost: number } | null {
    if (uvJump(tu, tv, a, b)) return null;
    const wings = sharedFaces(a, b);
    if (wings.length !== 2) return null;
    const keepFirst = quadricError(quadrics, b, px[a], py[a], pz[a]) + quadricError(quadrics, a, px[a], py[a], pz[a]);
    const keepSecond = quadricError(quadrics, a, px[b], py[b], pz[b]) + quadricError(quadrics, b, px[b], py[b], pz[b]);
    const keep = keepFirst < keepSecond || (keepFirst === keepSecond && a < b) ? a : b;
    const remove = keep === a ? b : a;
    if (!linkHolds(keep, remove, wings)) return null;
    if (flips(keep, remove)) return null;
    return { remove, keep, cost: Math.min(keepFirst, keepSecond) };
  }

  function validCollapse(remove: number, keep: number): boolean {
    if (uvJump(tu, tv, remove, keep)) return false;
    const wings = sharedFaces(remove, keep);
    if (wings.length !== 2) return false;
    if (!linkHolds(keep, remove, wings)) return false;
    return !flips(keep, remove);
  }

  function holds(face: number, vertex: number): boolean {
    return f0[face] === vertex || f1[face] === vertex || f2[face] === vertex;
  }

  function sharedFaces(a: number, b: number): number[] {
    const wings: number[] = [];
    for (const face of adj[a]) {
      if (!alive[face] || !holds(face, a)) continue;
      const tri = [f0[face], f1[face], f2[face]];
      if (!tri.includes(b)) continue;
      const wing = tri.find((vertex) => vertex !== a && vertex !== b);
      if (wing != null) wings.push(wing);
    }
    return wings;
  }

  function linkHolds(keep: number, remove: number, wings: number[]): boolean {
    const aroundKeep = neighbors(keep);
    const aroundRemove = neighbors(remove);
    const shared: number[] = [];
    for (const vertex of aroundKeep) if (aroundRemove.has(vertex)) shared.push(vertex);
    if (shared.length !== wings.length) return false;
    const wingSet = new Set(wings);
    return shared.every((vertex) => wingSet.has(vertex));
  }

  function neighbors(vertex: number): Set<number> {
    const found = new Set<number>();
    for (const face of adj[vertex]) {
      if (!alive[face] || !holds(face, vertex)) continue;
      for (const corner of [f0[face], f1[face], f2[face]]) if (corner !== vertex) found.add(corner);
    }
    return found;
  }

  function flips(keep: number, remove: number): boolean {
    for (const face of adj[remove]) {
      if (!alive[face] || !holds(face, remove)) continue;
      const tri = [f0[face], f1[face], f2[face]];
      if (tri.includes(keep)) continue;
      const before = faceNormal(px, py, pz, tri[0], tri[1], tri[2]);
      const next = tri.map((vertex) => (vertex === remove ? keep : vertex));
      const after = faceNormal(px, py, pz, next[0], next[1], next[2]);
      if (before[0] * after[0] + before[1] * after[1] + before[2] * after[2] < 0) return true;
    }
    return false;
  }

  while (remaining > targetTriangles && heap.size) {
    const item = heap.pop()!;
    const { remove, keep } = item;
    if (gen[remove] + gen[keep] !== item.stamp) continue;
    if (!validCollapse(remove, keep)) continue;
    const removedFaces = collapse(keep, remove);
    if (!removedFaces) continue;
    remaining -= removedFaces;
    addInto(quadrics, keep, remove);
    gen[keep] += 1;
    gen[remove] += 1;
    for (const face of adj[keep]) {
      if (!alive[face]) continue;
      const tri = [f0[face], f1[face], f2[face]];
      for (const corner of tri) if (corner !== keep) consider(keep, corner);
    }
  }

  function collapse(keep: number, remove: number): number {
    let removedFaces = 0;
    const faces = adj[remove].slice();
    for (const face of faces) {
      if (!alive[face] || !holds(face, remove)) continue;
      const tri = [f0[face], f1[face], f2[face]];
      if (tri.includes(keep)) {
        alive[face] = 0;
        removedFaces += 1;
        continue;
      }
      const next = tri.map((vertex) => (vertex === remove ? keep : vertex)) as [number, number, number];
      if (next[0] === next[1] || next[1] === next[2] || next[0] === next[2]) {
        alive[face] = 0;
        removedFaces += 1;
        continue;
      }
      f0[face] = next[0];
      f1[face] = next[1];
      f2[face] = next[2];
      adj[keep].push(face);
    }
    return removedFaces;
  }

  const remap = new Int32Array(vertexCount).fill(-1);
  const positions: number[] = [];
  const uvs: number[] = [];
  const faces: number[] = [];
  for (let face = 0; face < faceCount; face++) {
    if (!alive[face]) continue;
    const tri = [f0[face], f1[face], f2[face]];
    if (new Set(tri).size < 3) continue;
    for (const vertex of tri) {
      let index = remap[vertex];
      if (index < 0) {
        index = positions.length / 3;
        remap[vertex] = index;
        positions.push(px[vertex], py[vertex], pz[vertex]);
        uvs.push(tu[vertex], tv[vertex]);
      }
      faces.push(index);
    }
  }
  return faces.length >= 3 ? { positions, uvs, faces } : mesh;
}

export function componentCount(mesh: Surface): number {
  const count = mesh.positions.length / 3;
  const parent = new Int32Array(count).map((_, index) => index);
  const find = (vertex: number): number => {
    let at = vertex;
    while (parent[at] !== at) at = parent[at];
    return at;
  };
  const union = (a: number, b: number) => {
    const left = find(a);
    const right = find(b);
    if (left !== right) parent[right] = left;
  };
  const used = new Uint8Array(count);
  for (let index = 0; index < mesh.faces.length; index += 3) {
    const a = mesh.faces[index];
    const b = mesh.faces[index + 1];
    const c = mesh.faces[index + 2];
    used[a] = 1;
    used[b] = 1;
    used[c] = 1;
    union(a, b);
    union(b, c);
  }
  const roots = new Set<number>();
  for (let vertex = 0; vertex < count; vertex++) if (used[vertex]) roots.add(find(vertex));
  return roots.size;
}

function uvJump(u: Float64Array, v: Float64Array, a: number, b: number): boolean {
  const du = u[a] - u[b];
  const dv = v[a] - v[b];
  return du * du + dv * dv > 0.25 * 0.25;
}

function addFaceQuadric(quadrics: Float64Array, px: Float64Array, py: Float64Array, pz: Float64Array, a: number, b: number, c: number): void {
  const ux = px[b] - px[a];
  const uy = py[b] - py[a];
  const uz = pz[b] - pz[a];
  const vx = px[c] - px[a];
  const vy = py[c] - py[a];
  const vz = pz[c] - pz[a];
  let nx = uy * vz - uz * vy;
  let ny = uz * vx - ux * vz;
  let nz = ux * vy - uy * vx;
  const area = Math.hypot(nx, ny, nz);
  if (area < 1e-20) return;
  nx /= area;
  ny /= area;
  nz /= area;
  const d = -(nx * px[a] + ny * py[a] + nz * pz[a]);
  const weight = area * 0.5;
  addPlane(quadrics, a, nx, ny, nz, d, weight);
  addPlane(quadrics, b, nx, ny, nz, d, weight);
  addPlane(quadrics, c, nx, ny, nz, d, weight);
}

function addPlane(quadrics: Float64Array, vertex: number, a: number, b: number, c: number, d: number, weight: number): void {
  const at = vertex * 10;
  quadrics[at] += a * a * weight;
  quadrics[at + 1] += a * b * weight;
  quadrics[at + 2] += a * c * weight;
  quadrics[at + 3] += a * d * weight;
  quadrics[at + 4] += b * b * weight;
  quadrics[at + 5] += b * c * weight;
  quadrics[at + 6] += b * d * weight;
  quadrics[at + 7] += c * c * weight;
  quadrics[at + 8] += c * d * weight;
  quadrics[at + 9] += d * d * weight;
}

function addInto(quadrics: Float64Array, keep: number, remove: number): void {
  const to = keep * 10;
  const from = remove * 10;
  for (let index = 0; index < 10; index++) quadrics[to + index] += quadrics[from + index];
}

function quadricError(quadrics: Float64Array, vertex: number, x: number, y: number, z: number): number {
  const at = vertex * 10;
  const q00 = quadrics[at];
  const q01 = quadrics[at + 1];
  const q02 = quadrics[at + 2];
  const q03 = quadrics[at + 3];
  const q11 = quadrics[at + 4];
  const q12 = quadrics[at + 5];
  const q13 = quadrics[at + 6];
  const q22 = quadrics[at + 7];
  const q23 = quadrics[at + 8];
  const q33 = quadrics[at + 9];
  return q00 * x * x + 2 * q01 * x * y + 2 * q02 * x * z + 2 * q03 * x + q11 * y * y + 2 * q12 * y * z + 2 * q13 * y + q22 * z * z + 2 * q23 * z + q33;
}

function faceNormal(px: Float64Array, py: Float64Array, pz: Float64Array, a: number, b: number, c: number): [number, number, number] {
  const ux = px[b] - px[a];
  const uy = py[b] - py[a];
  const uz = pz[b] - pz[a];
  const vx = px[c] - px[a];
  const vy = py[c] - py[a];
  const vz = pz[c] - pz[a];
  return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
}

type HeapItem = { cost: number; remove: number; keep: number; stamp: number };

class Heap {
  private data: HeapItem[] = [];

  get size(): number {
    return this.data.length;
  }

  push(item: HeapItem): void {
    const data = this.data;
    data.push(item);
    let index = data.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (data[parent].cost <= data[index].cost) break;
      const swap = data[parent];
      data[parent] = data[index];
      data[index] = swap;
      index = parent;
    }
  }

  pop(): HeapItem | undefined {
    const data = this.data;
    if (!data.length) return undefined;
    const top = data[0];
    const last = data.pop()!;
    if (data.length) {
      data[0] = last;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < data.length && data[left].cost < data[smallest].cost) smallest = left;
        if (right < data.length && data[right].cost < data[smallest].cost) smallest = right;
        if (smallest === index) break;
        const swap = data[smallest];
        data[smallest] = data[index];
        data[index] = swap;
        index = smallest;
      }
    }
    return top;
  }
}
