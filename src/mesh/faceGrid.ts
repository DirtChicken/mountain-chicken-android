import type { Vector3 } from "../domain/types";
import type { SurfaceMesh } from "./types";

/** A rock face is a sheet. Sparse hit-tests are far apart, so they need a grid, not a blob around each point. */
export function prefersFaceGrid(points: Vector3[]): boolean {
  if (points.length < 12) return false;
  const ratio = thicknessRatio(points);
  const spacing = medianSpacing(points);
  return ratio < 0.12 || spacing > 0.09;
}

export function medianSpacing(points: Vector3[]): number {
  if (points.length < 2) return 0;
  const step = Math.max(1, Math.floor(points.length / 240));
  const gaps: number[] = [];
  for (let i = 0; i < points.length; i += step) {
    let best = Infinity;
    const point = points[i];
    for (let j = 0; j < points.length; j += step) {
      if (i === j) continue;
      const distance = (point.x - points[j].x) ** 2 + (point.y - points[j].y) ** 2 + (point.z - points[j].z) ** 2;
      if (distance < best) best = distance;
    }
    if (best < Infinity) gaps.push(Math.sqrt(best));
  }
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)] ?? 0;
}

/** Interpolate a solid sheet through the samples and fill the holes between them. */
export function faceGrid(points: Vector3[]): SurfaceMesh | null {
  if (points.length < 12) return null;
  const origin = mean(points);
  const axes = pcaAxes(points);
  const plane = points.map((point) => {
    const relative = { x: point.x - origin.x, y: point.y - origin.y, z: point.z - origin.z };
    return { u: dot(relative, axes.u), v: dot(relative, axes.v), h: dot(relative, axes.n) };
  });
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (const sample of plane) {
    uMin = Math.min(uMin, sample.u);
    uMax = Math.max(uMax, sample.u);
    vMin = Math.min(vMin, sample.v);
    vMax = Math.max(vMax, sample.v);
  }
  const spanU = Math.max(uMax - uMin, 1e-3);
  const spanV = Math.max(vMax - vMin, 1e-3);
  const spacing = Math.max(medianSpacing(points), 0.04);
  const cell = Math.min(Math.max(spanU, spanV) / 36, Math.max(0.035, spacing * 0.55));
  const cols = Math.max(8, Math.min(56, Math.ceil(spanU / cell) + 1));
  const rows = Math.max(8, Math.min(56, Math.ceil(spanV / cell) + 1));
  const heights = new Float64Array(cols * rows);
  heights.fill(Number.NaN);
  const radius = Math.max(cell * 2.2, spacing * 1.25);
  const radiusSq = radius * radius;
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const u = uMin + (col / (cols - 1)) * spanU;
      const v = vMin + (row / (rows - 1)) * spanV;
      let weight = 0;
      let height = 0;
      for (const sample of plane) {
        const du = sample.u - u;
        const dv = sample.v - v;
        const distanceSq = du * du + dv * dv;
        if (distanceSq > radiusSq) continue;
        const influence = 1 / (distanceSq + cell * cell * 0.15);
        weight += influence;
        height += influence * sample.h;
      }
      if (weight > 0) heights[row * cols + col] = height / weight;
    }
  }
  for (let pass = 0; pass < rows + cols; pass++) {
    const next = heights.slice();
    let filled = 0;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const index = row * cols + col;
        if (Number.isFinite(heights[index])) continue;
        let sum = 0;
        let count = 0;
        for (const [dr, dc] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          const nr = row + dr;
          const nc = col + dc;
          if (nr < 0 || nc < 0 || nr >= rows || nc >= cols) continue;
          const neighbor = heights[nr * cols + nc];
          if (!Number.isFinite(neighbor)) continue;
          sum += neighbor;
          count++;
        }
        if (count >= 1) {
          next[index] = sum / count;
          filled++;
        }
      }
    }
    heights.set(next);
    if (filled === 0) break;
  }

  const positions: number[] = [];
  const indexOf = new Int32Array(cols * rows);
  indexOf.fill(-1);
  const vertexAt = (col: number, row: number): number => {
    const slot = row * cols + col;
    const height = heights[slot];
    if (!Number.isFinite(height)) return -1;
    if (indexOf[slot] >= 0) return indexOf[slot];
    const u = uMin + (col / (cols - 1)) * spanU;
    const v = vMin + (row / (rows - 1)) * spanV;
    const next = positions.length / 3;
    indexOf[slot] = next;
    positions.push(
      origin.x + axes.u.x * u + axes.v.x * v + axes.n.x * height,
      origin.y + axes.u.y * u + axes.v.y * v + axes.n.y * height,
      origin.z + axes.u.z * u + axes.v.z * v + axes.n.z * height,
    );
    return next;
  };
  const indices: number[] = [];
  for (let row = 0; row < rows - 1; row++) {
    for (let col = 0; col < cols - 1; col++) {
      const a = vertexAt(col, row);
      const b = vertexAt(col + 1, row);
      const c = vertexAt(col, row + 1);
      const d = vertexAt(col + 1, row + 1);
      if (a < 0 || b < 0 || c < 0 || d < 0) continue;
      indices.push(a, c, b, b, c, d);
    }
  }
  if (indices.length < 12) return null;
  const positionArray = Float32Array.from(positions);
  const indexArray = Uint32Array.from(indices);
  return {
    positions: positionArray,
    normals: new Float32Array(positionArray.length),
    indices: indexArray,
    bounds: boundsOfPositions(positionArray),
  };
}

function boundsOfPositions(positions: Float32Array): SurfaceMesh["bounds"] {
  const min = { x: Infinity, y: Infinity, z: Infinity };
  const max = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (let i = 0; i < positions.length; i += 3) {
    min.x = Math.min(min.x, positions[i]);
    min.y = Math.min(min.y, positions[i + 1]);
    min.z = Math.min(min.z, positions[i + 2]);
    max.x = Math.max(max.x, positions[i]);
    max.y = Math.max(max.y, positions[i + 1]);
    max.z = Math.max(max.z, positions[i + 2]);
  }
  return { min, max };
}

function thicknessRatio(points: Vector3[]): number {
  const values = pcaAxes(points).values;
  const wide = Math.max(values[2], 1e-8);
  return values[0] / wide;
}

function mean(points: Vector3[]): Vector3 {
  const total = points.reduce((sum, point) => ({ x: sum.x + point.x, y: sum.y + point.y, z: sum.z + point.z }), { x: 0, y: 0, z: 0 });
  return { x: total.x / points.length, y: total.y / points.length, z: total.z / points.length };
}

function dot(a: Vector3, b: Vector3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function pcaAxes(points: Vector3[]): { u: Vector3; v: Vector3; n: Vector3; values: number[] } {
  const origin = mean(points);
  const covariance = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (const point of points) {
    const x = point.x - origin.x;
    const y = point.y - origin.y;
    const z = point.z - origin.z;
    const column = [x, y, z];
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 3; col++) covariance[row][col] += column[row] * column[col];
    }
  }
  const eigen = jacobi(covariance);
  const order = [0, 1, 2].sort((a, b) => eigen.values[a] - eigen.values[b]);
  const axis = (index: number): Vector3 => {
    const column = order[index];
    const vector = { x: eigen.vectors[0][column], y: eigen.vectors[1][column], z: eigen.vectors[2][column] };
    const len = Math.hypot(vector.x, vector.y, vector.z) || 1;
    return { x: vector.x / len, y: vector.y / len, z: vector.z / len };
  };
  return {
    n: axis(0),
    v: axis(1),
    u: axis(2),
    values: order.map((index) => Math.max(0, eigen.values[index])),
  };
}

function jacobi(matrix: number[][]): { values: number[]; vectors: number[][] } {
  const a = matrix.map((row) => row.slice());
  const vectors = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let iteration = 0; iteration < 24; iteration++) {
    let p = 0;
    let q = 1;
    let largest = Math.abs(a[0][1]);
    if (Math.abs(a[0][2]) > largest) {
      p = 0;
      q = 2;
      largest = Math.abs(a[0][2]);
    }
    if (Math.abs(a[1][2]) > largest) {
      p = 1;
      q = 2;
      largest = Math.abs(a[1][2]);
    }
    if (largest < 1e-12) break;
    const app = a[p][p];
    const aqq = a[q][q];
    const apq = a[p][q];
    const tau = (aqq - app) / (2 * apq || 1e-12);
    const tangent = Math.sign(tau || 1) / (Math.abs(tau) + Math.sqrt(1 + tau * tau));
    const cosine = 1 / Math.sqrt(1 + tangent * tangent);
    const sine = tangent * cosine;
    a[p][p] = app - tangent * apq;
    a[q][q] = aqq + tangent * apq;
    a[p][q] = 0;
    a[q][p] = 0;
    for (let k = 0; k < 3; k++) {
      if (k === p || k === q) continue;
      const aik = a[k][p];
      const akq = a[k][q];
      a[k][p] = a[p][k] = cosine * aik - sine * akq;
      a[k][q] = a[q][k] = sine * aik + cosine * akq;
    }
    for (let k = 0; k < 3; k++) {
      const vip = vectors[k][p];
      const viq = vectors[k][q];
      vectors[k][p] = cosine * vip - sine * viq;
      vectors[k][q] = sine * vip + cosine * viq;
    }
  }
  return { values: [a[0][0], a[1][1], a[2][2]], vectors };
}
