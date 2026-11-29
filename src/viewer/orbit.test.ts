import assert from "node:assert/strict";
import test from "node:test";
import { clampPitch, panTarget, PITCH_MAX } from "./orbit";

test("pitch can look over the top and under the rock without flipping past the pole", () => {
  assert.ok(clampPitch(2) <= PITCH_MAX);
  assert.ok(clampPitch(2) > 1.4);
  assert.ok(clampPitch(-2) < -1.4);
});

test("dragging right slides the target to the left when the camera looks down -Z", () => {
  const next = panTarget({ x: 0, y: 1, z: 0 }, 0, 0, 2, 100, 0, 200);
  assert.ok(next.x < 0);
  assert.equal(next.y, 1);
});
