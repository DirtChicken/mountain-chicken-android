import type { Vector3 } from "../domain/types";

export const ORBIT_SECTORS = 12;
export const ORBIT_BANDS = 3;

export type OrbitCoverage = {
  /** Band-major: low, mid, high. Twelve sectors in each band, starting at +Z and turning toward +X. */
  filled: boolean[];
  sectors: number;
  bands: number;
};

export function orbitCoverage(cameras: Vector3[], center: Vector3 | null): OrbitCoverage {
  const filled = new Array<boolean>(ORBIT_SECTORS * ORBIT_BANDS).fill(false);
  if (!center || cameras.length === 0) return { filled, sectors: ORBIT_SECTORS, bands: ORBIT_BANDS };
  let minY = Infinity;
  let maxY = -Infinity;
  for (const camera of cameras) {
    minY = Math.min(minY, camera.y);
    maxY = Math.max(maxY, camera.y);
  }
  const span = Math.max(0.45, maxY - minY);
  for (const camera of cameras) {
    const dx = camera.x - center.x;
    const dz = camera.z - center.z;
    if (dx * dx + dz * dz < 1e-6) continue;
    let angle = Math.atan2(dx, dz);
    if (angle < 0) angle += Math.PI * 2;
    const sector = Math.min(ORBIT_SECTORS - 1, Math.floor((angle / (Math.PI * 2)) * ORBIT_SECTORS));
    const height = (camera.y - minY) / span;
    const band = height < 0.34 ? 0 : height < 0.67 ? 1 : 2;
    filled[band * ORBIT_SECTORS + sector] = true;
  }
  return { filled, sectors: ORBIT_SECTORS, bands: ORBIT_BANDS };
}

export function centroid(points: Vector3[]): Vector3 | null {
  if (points.length === 0) return null;
  let x = 0;
  let y = 0;
  let z = 0;
  for (const point of points) {
    x += point.x;
    y += point.y;
    z += point.z;
  }
  return { x: x / points.length, y: y / points.length, z: z / points.length };
}

export function orbitAdvice(coverage: OrbitCoverage, photos: number): string {
  const open = openSectors(coverage);
  const low = bandCount(coverage, 0);
  const high = bandCount(coverage, 2);
  if (photos < 8) {
    return "Walk a slow circle. Aim for 80 to 150 sharp photos, each overlapping the last by about 70%. Inner dots are the low pass, outer dots the high pass. Another lap stays in this scan.";
  }
  if (open > 0) {
    return `${open} sides are still open. Keep circling. A low pass and a high pass fill the other rings, and a second lap stays in this scan.`;
  }
  if (low < 8) return "The sides are in. Drop lower and walk the circle again so the bottom of the rock is photographed.";
  if (high < 8) return "Raise the phone and walk the circle again. The top ring is still thin.";
  if (photos < 80) {
    return `${photos} photos so far. 80 to 150 with about 70% overlap holds the texture. Another slow lap still counts.`;
  }
  return `${photos} photos, and the ring is covered. One more slow lap still helps. Finish when the rock looks complete.`;
}

function openSectors(coverage: OrbitCoverage): number {
  let open = 0;
  for (let sector = 0; sector < coverage.sectors; sector++) {
    let seen = false;
    for (let band = 0; band < coverage.bands; band++) seen ||= coverage.filled[band * coverage.sectors + sector];
    if (!seen) open += 1;
  }
  return open;
}

function bandCount(coverage: OrbitCoverage, band: number): number {
  let count = 0;
  for (let sector = 0; sector < coverage.sectors; sector++) {
    if (coverage.filled[band * coverage.sectors + sector]) count += 1;
  }
  return count;
}
