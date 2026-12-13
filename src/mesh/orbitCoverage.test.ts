import assert from "node:assert/strict";
import test from "node:test";
import { centroid, orbitAdvice, orbitCoverage } from "./orbitCoverage";

test("a camera in front of the rock fills the forward sector", () => {
  const center = centroid([{ x: 0, y: 1, z: 0 }]);
  const coverage = orbitCoverage([{ x: 0, y: 1, z: 2 }], center);
  assert.equal(coverage.filled[0], true);
  assert.equal(coverage.filled.filter(Boolean).length, 1);
});

test("a high pass lands on the upper ring and overhead is its own band", () => {
  const cameras = [
    { x: 0, y: 0.2, z: 2 },
    { x: 0.4, y: 3.2, z: 0.4 },
  ];
  const coverage = orbitCoverage(cameras, { x: 0, y: 0.8, z: 0 });
  assert.equal(coverage.filled[0], true);
  assert.equal(coverage.filled.slice(36, 48).some(Boolean), true);
  assert.match(orbitAdvice(coverage, 4), /80 or more/);
});

test("an open side asks for another lap", () => {
  const cameras = Array.from({ length: 10 }, (_, index) => {
    const angle = (index / 12) * Math.PI * 2;
    return { x: Math.sin(angle) * 2, y: 1, z: Math.cos(angle) * 2 };
  });
  const advice = orbitAdvice(orbitCoverage(cameras, { x: 0, y: 1, z: 0 }), 40);
  assert.match(advice, /still open|low pass|high pass|Another/);
});
