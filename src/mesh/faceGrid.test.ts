import assert from "node:assert/strict";
import test from "node:test";
import type { Vector3 } from "../domain/types";
import { faceGrid, prefersFaceGrid } from "./faceGrid";
import { reconstructSurface } from "./reconstruct";

test("sparse face samples become one connected sheet", () => {
  const points: Vector3[] = [];
  for (let y = 0; y <= 1.6; y += 0.2) {
    for (let x = 0; x <= 2; x += 0.2) {
      points.push({ x, y, z: 0.03 * Math.sin(x) });
    }
  }
  assert.equal(prefersFaceGrid(points), true);
  const mesh = reconstructSurface(points);
  assert.ok(mesh);
  assert.ok(mesh.indices.length / 3 > points.length);
  assert.equal(components(mesh.indices), 1);
  assert.ok(mesh.bounds.max.x - mesh.bounds.min.x > 1.6);
  assert.ok(mesh.bounds.max.y - mesh.bounds.min.y > 1.2);
  let onSheet = 0;
  for (let i = 2; i < mesh.positions.length; i += 3) {
    if (Math.abs(mesh.positions[i]) < 0.2) onSheet++;
  }
  assert.ok(onSheet / (mesh.positions.length / 3) > 0.9);
});

test("a direct face grid fills the gap between two rows", () => {
  const points: Vector3[] = [];
  for (const y of [0, 1.2]) {
    for (let x = 0; x <= 1.5; x += 0.25) points.push({ x, y, z: 0 });
  }
  const mesh = faceGrid(points);
  assert.ok(mesh);
  assert.equal(components(mesh.indices), 1);
  let mid = 0;
  for (let i = 1; i < mesh.positions.length; i += 3) {
    if (mesh.positions[i] > 0.3 && mesh.positions[i] < 0.9) mid++;
  }
  assert.ok(mid > 8);
});

function components(indices: Uint32Array): number {
  const parent = new Map<number, number>();
  const find = (index: number): number => {
    const known = parent.get(index);
    if (known == null) {
      parent.set(index, index);
      return index;
    }
    if (known === index) return index;
    const root = find(known);
    parent.set(index, root);
    return root;
  };
  const unite = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (let i = 0; i < indices.length; i += 3) {
    unite(indices[i], indices[i + 1]);
    unite(indices[i + 1], indices[i + 2]);
  }
  const roots = new Set<number>();
  for (const index of parent.keys()) roots.add(find(index));
  return roots.size;
}
