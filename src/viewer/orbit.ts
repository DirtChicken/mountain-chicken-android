import type { Vector3 } from "../domain/types";

export const PITCH_MIN = -Math.PI / 2 + 0.08;
export const PITCH_MAX = Math.PI / 2 - 0.08;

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
