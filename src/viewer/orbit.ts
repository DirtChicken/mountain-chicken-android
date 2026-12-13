import type { Vector3 } from "../domain/types";
import { diagonal, midpoint } from "../domain/vec";

export const PITCH_MIN = -Math.PI / 2 + 0.08;
export const PITCH_MAX = Math.PI / 2 - 0.08;

export type OrbitFrame = {
  yaw: number;
  pitch: number;
  distance: number;
  target: Vector3;
  minDistance: number;
  maxDistance: number;
};

/** Home pose for an explicit recenter. Gestures must not call this. */
export function frameOrbit(bounds: { min: Vector3; max: Vector3 } | undefined): OrbitFrame {
  const finite = bounds && [bounds.min.x, bounds.min.y, bounds.min.z, bounds.max.x, bounds.max.y, bounds.max.z].every((value) => Number.isFinite(value));
  const span = finite && bounds ? diagonal(bounds) : 1.5;
  const limits = distanceLimits(span);
  return {
    yaw: 0.6,
    pitch: 0.35,
    distance: Math.min(limits.max, Math.max(limits.min, (Number.isFinite(span) ? span : 1.5) * 1.8)),
    target: finite && bounds ? midpoint(bounds.min, bounds.max) : { x: 0, y: 1, z: 0 },
    minDistance: limits.min,
    maxDistance: limits.max,
  };
}

export function distanceLimits(span: number): { min: number; max: number } {
  const size = Number.isFinite(span) && span > 0 ? span : 1.5;
  return { min: Math.max(0.18, size * 0.05), max: Math.max(8, size * 6) };
}

/** Zoom from the distance when the pinch began. A wider finger span moves closer. */
export function pinchDistance(startDistance: number, startSpan: number, span: number, min: number, max: number): number {
  if (!(startSpan > 0) || !(span > 0) || !Number.isFinite(startDistance)) return clampRange(startDistance || 2, min, max);
  return clampRange(startDistance * (startSpan / span), min, max);
}

export function smoothDistance(current: number, goal: number, amount = 0.65): number {
  if (!Number.isFinite(current)) return goal;
  return current + (goal - current) * amount;
}

export function meshFrameKey(mesh: { positions: ArrayLike<number>; bounds: { min: Vector3; max: Vector3 } }): string {
  const { min, max } = mesh.bounds;
  return [mesh.positions.length, min.x, min.y, min.z, max.x, max.y, max.z].map((value) => Number(value).toFixed(2)).join(":");
}

function clampRange(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function clampPitch(pitch: number): number {
  return Math.min(PITCH_MAX, Math.max(PITCH_MIN, pitch));
}

/** Screen drag moves the orbit target with the finger. Yaw 0 looks down -Z, so screen-right is +X. */
export function panTarget(
  target: Vector3,
  yaw: number,
  pitch: number,
  distance: number,
  dx: number,
  dy: number,
  viewHeight: number,
): Vector3 {
  const { right, up } = cameraBasis(yaw, pitch);
  const scale = distance / Math.max(1, viewHeight);
  return {
    x: target.x - (dx * right.x + dy * up.x) * scale,
    y: target.y - (dx * right.y + dy * up.y) * scale,
    z: target.z - (dx * right.z + dy * up.z) * scale,
  };
}

function cameraBasis(yaw: number, pitch: number): { right: Vector3; up: Vector3 } {
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const sy = Math.sin(yaw);
  const cy = Math.cos(yaw);
  const zx = cp * sy;
  const zy = sp;
  const zz = cp * cy;
  const length = Math.hypot(zz, zx) || 1;
  const right = { x: zz / length, y: 0, z: -zx / length };
  return {
    right,
    up: {
      x: zy * right.z - zz * right.y,
      y: zz * right.x - zx * right.z,
      z: zx * right.y - zy * right.x,
    },
  };
}
