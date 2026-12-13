import assert from "node:assert/strict";
import test from "node:test";
import { DETAIL_SHOT_GAP_MS, detailPhotoDecision } from "./scanCapture";

test("a slow 40 second walk around a small boulder keeps at least 80 photos", () => {
  const radius = 1.1;
  const speed = 0.45;
  const dt = DETAIL_SHOT_GAP_MS / 1000;
  let kept = 0;
  let lastAttempt = null as { x: number; y: number; z: number } | null;
  let lastKept = null as { x: number; y: number; z: number } | null;
  let lastForward = null as { x: number; y: number; z: number } | null;
  const steps = Math.floor(40 / dt);
  for (let i = 0; i < steps; i++) {
    const angle = (speed * i * dt) / radius;
    const place = { x: Math.cos(angle) * radius, y: 1.2, z: Math.sin(angle) * radius };
    const forward = { x: -Math.sin(angle), y: 0, z: Math.cos(angle) };
    const decision = detailPhotoDecision({
      place,
      forward,
      lastAttemptPlace: lastAttempt,
      lastKeptPlace: lastKept,
      lastKeptForward: lastForward,
      dtSeconds: dt,
    });
    lastAttempt = place;
    if (decision === "keep") {
      kept += 1;
      lastKept = place;
      lastForward = forward;
    }
  }
  assert.ok(kept >= 80, `kept ${kept}`);
  assert.ok(kept / 40 >= 2 && kept / 40 <= 3.1, `rate ${kept / 40}`);
});

test("a still camera keeps one photo and a sprint is dropped", () => {
  const place = { x: 0, y: 1, z: 2 };
  const forward = { x: 0, y: 0, z: -1 };
  assert.equal(detailPhotoDecision({
    place,
    forward,
    lastAttemptPlace: null,
    lastKeptPlace: null,
    lastKeptForward: null,
    dtSeconds: 0.38,
  }), "keep");
  assert.equal(detailPhotoDecision({
    place,
    forward,
    lastAttemptPlace: place,
    lastKeptPlace: place,
    lastKeptForward: forward,
    dtSeconds: 0.38,
  }), "still");
  assert.equal(detailPhotoDecision({
    place: { x: 1, y: 1, z: 2 },
    forward,
    lastAttemptPlace: place,
    lastKeptPlace: place,
    lastKeptForward: forward,
    dtSeconds: 0.38,
  }), "fast");
});

test("turning in place still takes a photo", () => {
  const place = { x: 0, y: 1, z: 1 };
  const decision = detailPhotoDecision({
    place,
    forward: { x: 1, y: 0, z: 0 },
    lastAttemptPlace: place,
    lastKeptPlace: place,
    lastKeptForward: { x: 0, y: 0, z: -1 },
    dtSeconds: 0.38,
  });
  assert.equal(decision, "keep");
});
