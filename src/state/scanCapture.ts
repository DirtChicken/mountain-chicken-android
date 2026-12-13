import { noteDepthSample, resetDepthReport } from "../device/depthReport";
import { noteKeyframeCaptured } from "../device/textureReport";
import { dist, dot, length, normalize, sub } from "../domain/vec";
import type { Vector3 } from "../domain/types";
import { coverageAdvice, coverageGrid, type CoverageCell } from "../mesh/coverage";
import { centroid, coveragePercent, orbitAdvice, orbitCoverage } from "../mesh/orbitCoverage";
import { FUSION_VOXEL, fuseSample } from "../mesh/fusion";
import { hasCameraPose, type ScanPhoto } from "../mesh/photo";
import { pointsFromMap } from "../mesh/samples";
import type { Accum, SampleKind } from "../mesh/types";

export type CaptureSnapshot = {
  sampleCount: number;
  depthCount: number;
  featureCount: number;
  planeCount: number;
  tracking: string;
  source: string;
  worldVertices: number;
  worldTriangles: number;
  accumulated: boolean;
  coaching: string;
  paused: boolean;
  photoCount: number;
  detail: boolean;
  coverage: CoverageCell[][];
  orbit: boolean[];
  warning: string;
  coveragePercent: number;
  coverageHint: string;
  domeCenter: Vector3 | null;
  shutter: number;
};

const map = new Map<string, Accum>();
const photos: ScanPhoto[] = [];
let origin: Vector3 | null = null;
let tracking = "starting";
let source = "waiting";
let worldVertices = 0;
let worldTriangles = 0;
let accumulated = false;
let coaching = "Point the camera at the rock.";
let trackingMessage = "Point the camera at the rock.";
let paused = false;
let detail = false;
let voxel = FUSION_VOXEL;
let lastCamera: Vector3 | null = null;
let warning = "";
let warningUntil = 0;
let shutter = 0;
let snapshot: CaptureSnapshot = emptySnapshot();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;

export function resetCapture(): void {
  map.clear();
  photos.length = 0;
  lastPhotoAt = 0;
  lastPhotoPlace = null;
  lastKeptPlace = null;
  lastKeptForward = null;
  void clearDetailSpool();
  origin = null;
  tracking = "starting";
  source = "waiting";
  worldVertices = 0;
  worldTriangles = 0;
  accumulated = false;
  coaching = "Point the camera at the rock.";
  trackingMessage = coaching;
  paused = false;
  detail = false;
  voxel = FUSION_VOXEL;
  lastCamera = null;
  warning = "";
  warningUntil = 0;
  shutter = 0;
  resetDepthReport();
  publish();
}

export function setCapturePaused(next: boolean): void {
  paused = next;
  publish();
}

export function isCapturePaused(): boolean {
  return paused;
}

export function setDetailMode(on: boolean): void {
  detail = on;
  publish();
}

export function isDetailMode(): boolean {
  return detail;
}

export function noteCameraOrigin(position: Vector3): void {
  if (!origin) origin = { ...position };
  lastCamera = origin ? sub(position, origin) : { x: 0, y: 0, z: 0 };
}

export function noteSample(world: Vector3, kind: SampleKind): void {
  if (paused) return;
  const local = origin ? sub(world, origin) : world;
  voxel = fuseSample(map, local, kind, voxel);
  if (kind === "depth") noteDepthSample();
  schedule();
}

export function noteTracking(next: string, message: string): void {
  tracking = next;
  trackingMessage = message;
  schedule();
}

export function noteWorldMesh(stats: {
  source?: string;
  vertexCount?: number;
  triangleCount?: number;
  accumulated?: boolean;
}): void {
  source = stats.source ?? source;
  worldVertices = stats.vertexCount ?? 0;
  worldTriangles = stats.triangleCount ?? 0;
  accumulated = Boolean(stats.accumulated);
  schedule();
}

export function groupedSamples() {
  return pointsFromMap(map);
}

export function getScanOrigin(): Vector3 {
  return origin ? { ...origin } : { x: 0, y: 0, z: 0 };
}

export function getScanPhotos(): ScanPhoto[] {
  return photos.slice();
}

let lastPhotoAt = 0;
let lastPhotoPlace: Vector3 | null = null;
let lastKeptPlace: Vector3 | null = null;
let lastKeptForward: Vector3 | null = null;

/** High detail aims for about 2.5 kept frames a second while the camera is moving. */
export const DETAIL_SHOT_GAP_MS = 380;
export const DETAIL_MAX_SPEED = 1.6;
export const DETAIL_STILL_METERS = 0.05;
export const DETAIL_STILL_DOT = 0.985;
export const DETAIL_PHOTO_CAP = 300;

export type DetailKeep = "keep" | "fast" | "still";

/** Reject a run, or a frame that has not moved or turned since the last kept photo. */
export function detailPhotoDecision(input: {
  place: Vector3 | null;
  forward: Vector3 | null;
  lastAttemptPlace: Vector3 | null;
  lastKeptPlace: Vector3 | null;
  lastKeptForward: Vector3 | null;
  dtSeconds: number;
}): DetailKeep {
  if (!input.place) return "keep";
  if (input.lastAttemptPlace) {
    const step = dist(input.place, input.lastAttemptPlace);
    const dt = Math.max(0.05, input.dtSeconds);
    if (step / dt > DETAIL_MAX_SPEED) return "fast";
  }
  if (!input.lastKeptPlace) return "keep";
  const moved = dist(input.place, input.lastKeptPlace);
  const sameWay = input.forward && input.lastKeptForward ? directionDot(input.forward, input.lastKeptForward) : 1;
  if (moved < DETAIL_STILL_METERS && sameWay > DETAIL_STILL_DOT) return "still";
  return "keep";
}

function directionDot(a: Vector3, b: Vector3): number {
  if (length(a) < 1e-6 || length(b) < 1e-6) return 1;
  return dot(normalize(a), normalize(b));
}

export function addScanPhoto(photo: ScanPhoto): void {
  if (detail && (!hasCameraPose(photo.worldFromCamera) || photo.height > photo.width)) return;
  if (paused) return;
  const now = Date.now();
  const place = photoPosition(photo);
  const forward = photoForward(photo);
  if (detail) {
    const decision = detailPhotoDecision({
      place,
      forward,
      lastAttemptPlace: lastPhotoPlace,
      lastKeptPlace,
      lastKeptForward,
      dtSeconds: lastPhotoAt > 0 ? (now - lastPhotoAt) / 1000 : 1,
    });
    lastPhotoAt = now;
    lastPhotoPlace = place;
    if (decision === "fast") {
      noteCaptureWarning("Moving too fast. Slow the walk so the photos stay sharp.");
      return;
    }
    if (decision === "still") return;
    if (photos.length >= DETAIL_PHOTO_CAP) return;
  } else if (place && lastPhotoPlace && lastPhotoAt > 0) {
    const speed = dist(place, lastPhotoPlace) / Math.max(0.25, (now - lastPhotoAt) / 1000);
    lastPhotoAt = now;
    lastPhotoPlace = place;
    if (speed > 0.85) return;
    if (photos.some((existing) => {
      const other = photoPosition(existing);
      return other ? dist(place, other) < 0.22 : false;
    })) return;
  } else {
    lastPhotoAt = now;
    lastPhotoPlace = place;
  }
  photos.push(photo);
  if (detail) {
    lastKeptPlace = place;
    lastKeptForward = forward;
    shutter += 1;
    const kept = photos.length;
    spoolDetailPhoto(photo, kept).then(() => {
      if (photos.length - kept >= 8) photo.jpegBase64 = "";
    });
  }
  noteKeyframeCaptured(Math.round((photo.jpegBase64.length * 3) / 4));
  if (!detail && photos.length > 24) dropMostRedundant();
}

function onPhone(): boolean {
  return typeof navigator !== "undefined" && navigator.product === "ReactNative";
}

function spoolDetailPhoto(photo: ScanPhoto, index: number): Promise<void> {
  if (!onPhone()) return Promise.resolve();
  const jpeg = photo.jpegBase64;
  return (async () => {
    try {
      const { Directory, File, Paths } = await import("expo-file-system");
      const { fromBase64 } = await import("../codec/base64");
      const dir = new Directory(Paths.cache, "detail-capture");
      dir.create({ intermediates: true, idempotent: true });
      const file = new File(dir, `photo-${String(index).padStart(4, "0")}.jpg`);
      if (!file.exists) file.create();
      await file.write(fromBase64(jpeg));
    } catch {
      // The photo stays in memory until the face is saved.
    }
  })();
}

export function fusedCells(): { x: number; y: number; z: number; n: number }[] {
  return [...map.values()].map((cell) => ({
    x: cell.x / cell.n,
    y: cell.y / cell.n,
    z: cell.z / cell.n,
    n: cell.n,
  }));
}

function dropMostRedundant(): void {
  let worst = 0;
  let worstGap = Infinity;
  for (let i = 0; i < photos.length; i++) {
    const place = photoPosition(photos[i]);
    if (!place) continue;
    let nearest = Infinity;
    for (let j = 0; j < photos.length; j++) {
      if (i === j) continue;
      const other = photoPosition(photos[j]);
      if (!other) continue;
      nearest = Math.min(nearest, dist(place, other));
    }
    if (nearest < worstGap) {
      worstGap = nearest;
      worst = i;
    }
  }
  photos.splice(worst, 1);
}

function photoPosition(photo: ScanPhoto): Vector3 | null {
  if (photo.worldFromCamera && photo.worldFromCamera.length === 16) {
    return { x: photo.worldFromCamera[12], y: photo.worldFromCamera[13], z: photo.worldFromCamera[14] };
  }
  return photo.position ?? null;
}

function photoForward(photo: ScanPhoto): Vector3 | null {
  if (photo.forward) return photo.forward;
  const matrix = photo.worldFromCamera;
  if (!matrix || matrix.length !== 16) return null;
  return { x: -matrix[8], y: -matrix[9], z: -matrix[10] };
}

function clearDetailSpool(): void {
  if (!onPhone()) return;
  void (async () => {
    try {
      const { Directory, Paths } = await import("expo-file-system");
      const dir = new Directory(Paths.cache, "detail-capture");
      if (dir.exists) dir.delete();
    } catch {
      // A leftover cache file does not affect the next scan.
    }
  })();
}

export function noteCaptureWarning(message: string): void {
  warning = message;
  warningUntil = Date.now() + 5000;
  if (timer) return;
  publish();
}

export function subscribeCapture(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getCaptureSnapshot(): CaptureSnapshot {
  return snapshot;
}

function schedule(): void {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    publish();
  }, 180);
}

export function flushCapture(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  publish();
}

function publish(): void {
  const groups = pointsFromMap(map);
  const points = groups.depth.concat(groups.feature, groups.plane);
  const coverage = coverageGrid(points);
  const distance = lastCamera && points.length ? distanceToCloud(lastCamera, points) : null;
  const face = tracking === "locked" ? coverageAdvice(coverage, distance) : trackingMessage;
  const cameras = localCameras();
  const cloud = groups.depth.length >= 12 ? groups.depth : points;
  const localCenter = centroid(cloud.length ? cloud : cameras);
  const orbit = orbitCoverage(cameras, localCenter);
  if (detail && localCenter && lastCamera && length(sub(lastCamera, localCenter)) < 0.4 && Date.now() >= warningUntil) {
    warning = "Too close. Step back so more of the rock stays in frame.";
    warningUntil = Date.now() + 2500;
  }
  const blur = Date.now() < warningUntil ? `${warning} ` : "";
  coaching = paused
    ? "Paused. This is still the same scan. Resume to keep fusing, or finish when you mean to stop."
    : detail
      ? `${blur}${orbitAdvice(orbit, photos.length)}`
      : face;
  snapshot = {
    sampleCount: map.size,
    depthCount: groups.depth.length,
    featureCount: groups.feature.length,
    planeCount: groups.plane.length,
    tracking,
    source,
    worldVertices,
    worldTriangles,
    accumulated,
    coaching,
    paused,
    photoCount: photos.length,
    detail,
    coverage,
    orbit: orbit.filled,
    warning: Date.now() < warningUntil ? warning : "",
    coveragePercent: coveragePercent(orbit.filled),
    coverageHint: detail ? orbitAdvice(orbit, photos.length) : face,
    domeCenter: localCenter && origin
      ? { x: localCenter.x + origin.x, y: localCenter.y + origin.y, z: localCenter.z + origin.z }
      : localCenter,
    shutter,
  };
  listeners.forEach((listener) => listener());
}

function emptySnapshot(): CaptureSnapshot {
  return {
    sampleCount: 0,
    depthCount: 0,
    featureCount: 0,
    planeCount: 0,
    tracking: "starting",
    source: "waiting",
    worldVertices: 0,
    worldTriangles: 0,
    accumulated: false,
    coaching: "Point the camera at the rock.",
    paused: false,
    photoCount: 0,
    detail: false,
    coverage: Array.from({ length: 8 }, () => new Array<CoverageCell>(8).fill(0)),
    orbit: new Array<boolean>(48).fill(false),
    warning: "",
    coveragePercent: 0,
    coverageHint: "",
    domeCenter: null,
    shutter: 0,
  };
}

function localCameras(): Vector3[] {
  const cameras: Vector3[] = [];
  for (const photo of photos) {
    const place = photoPosition(photo);
    if (!place) continue;
    cameras.push(origin ? sub(place, origin) : place);
  }
  return cameras;
}

function distanceToCloud(camera: Vector3, points: Vector3[]): number {
  let nearest = Infinity;
  const step = Math.max(1, Math.floor(points.length / 80));
  for (let i = 0; i < points.length; i += step) {
    nearest = Math.min(nearest, length(sub(camera, points[i])));
  }
  return nearest;
}
