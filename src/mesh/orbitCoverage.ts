import type { Vector3 } from "../domain/types";

/** Marker distance from the rock, in scan metres. The gateway crops to this. */
export const DOME_RADIUS = 1.15;

export const ORBIT_SECTORS = 12;
/** Low, mid, high, and over the top. */
export const ORBIT_BANDS = 4;

export type OrbitCoverage = {
  /** Band-major. Twelve sectors in each band, starting at +Z and turning toward +X. */
  filled: boolean[];
  sectors: number;
  bands: number;
};

export type DomeMarker = {
  id: string;
  x: number;
  y: number;
  z: number;
  filled: boolean;
};

const BAND_ELEVATION = [0.12, 0.45, 0.9, 1.28];

export function orbitCoverage(cameras: Vector3[], center: Vector3 | null): OrbitCoverage {
  const filled = new Array<boolean>(ORBIT_SECTORS * ORBIT_BANDS).fill(false);
  if (!center || cameras.length === 0) return { filled, sectors: ORBIT_SECTORS, bands: ORBIT_BANDS };
  for (const camera of cameras) {
    const cell = viewCell(camera, center);
    if (!cell) continue;
    filled[cell.band * ORBIT_SECTORS + cell.sector] = true;
  }
  return { filled, sectors: ORBIT_SECTORS, bands: ORBIT_BANDS };
}

export function coveragePercent(filled: boolean[]): number {
  if (!filled.length) return 0;
  return Math.round((filled.filter(Boolean).length / filled.length) * 100);
}

export function domeMarkers(center: Vector3, filled: boolean[], radius = 1.2): DomeMarker[] {
  const markers: DomeMarker[] = [];
  for (let band = 0; band < ORBIT_BANDS; band++) {
    for (let sector = 0; sector < ORBIT_SECTORS; sector++) {
      const azimuth = ((sector + 0.5) / ORBIT_SECTORS) * Math.PI * 2;
      const elevation = BAND_ELEVATION[band] ?? 0.4;
      const horizontal = Math.cos(elevation) * radius;
      markers.push({
        id: `${band}-${sector}`,
        x: center.x + Math.sin(azimuth) * horizontal,
        y: center.y + Math.sin(elevation) * radius,
        z: center.z + Math.cos(azimuth) * horizontal,
        filled: Boolean(filled[band * ORBIT_SECTORS + sector]),
      });
    }
  }
  return markers;
}

function viewCell(camera: Vector3, center: Vector3): { sector: number; band: number } | null {
  const dx = camera.x - center.x;
  const dy = camera.y - center.y;
  const dz = camera.z - center.z;
  const horizontal = Math.hypot(dx, dz);
  if (horizontal < 1e-4 && Math.abs(dy) < 1e-4) return null;
  let angle = Math.atan2(dx, dz);
  if (angle < 0) angle += Math.PI * 2;
  const sector = Math.min(ORBIT_SECTORS - 1, Math.floor((angle / (Math.PI * 2)) * ORBIT_SECTORS));
  const elevation = Math.atan2(dy, Math.max(horizontal, 1e-4));
  const band = elevation < 0.22 ? 0 : elevation < 0.62 ? 1 : elevation < 1.05 ? 2 : 3;
  return { sector, band };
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
    return "Walk a slow circle. Aim for 80 or more sharp photos, up to 300. Inner dots are the low pass, outer dots the high pass. Another lap stays in this scan.";
  }
  if (open > 0) {
    return `${open} sides are still open. Keep circling. A low pass and a high pass fill the other rings, and a second lap stays in this scan.`;
  }
  const overhead = bandCount(coverage, 3);
  if (low < 8) return "Drop lower and walk the open side. The bottom ring is still thin.";
  if (high < 8) return "Raise the phone and walk the circle again. The high ring is still thin.";
  if (overhead < 6) return "Step around above the rock so the top of the dome fills in.";
  if (photos < 80) {
    return `${photos} photos so far. 80 or more holds the texture, up to 300. Another slow lap still counts.`;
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
