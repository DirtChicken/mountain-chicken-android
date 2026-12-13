import assert from "node:assert/strict";
import test from "node:test";
import { clampPitch, panTarget, pinchDistance, PITCH_MAX } from "./orbit";

test("pitch can look over the top and under the rock without flipping past the pole", () => {
  assert.ok(clampPitch(2) <= PITCH_MAX);
  assert.ok(clampPitch(2) > 1.4);
  assert.ok(clampPitch(-2) < -1.4);
});

test("a pinch zooms from the distance at its start, and the next pinch keeps that zoom", () => {
  const closer = pinchDistance(4, 100, 200, 0.2, 40);
  assert.equal(closer, 2);
  const closerAgain = pinchDistance(closer, 120, 240, 0.2, 40);
  assert.equal(closerAgain, 1);
  assert.equal(pinchDistance(1, 100, 10, 0.2, 40), 10);
  assert.equal(pinchDistance(1, 100, 1000, 0.2, 40), 0.2);
});

test("dragging right slides the target to the left when the camera looks down -Z", () => {
  const next = panTarget({ x: 0, y: 1, z: 0 }, 0, 0, 2, 100, 0, 200);
  assert.ok(next.x < 0);
  assert.equal(next.y, 1);
});
