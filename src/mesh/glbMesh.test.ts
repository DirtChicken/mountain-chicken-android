import assert from "node:assert/strict";
import test from "node:test";
import { surfaceFromGlb } from "./glbMesh";
import { raycastMesh } from "../viewer/raycast";

test("a detailed GLB triangle is what a tap hits", () => {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const bin = new Uint8Array(positions.byteLength + indices.byteLength);
  bin.set(new Uint8Array(positions.buffer), 0);
  bin.set(new Uint8Array(indices.buffer), positions.byteLength);
  const json = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
  };
  const mesh = surfaceFromGlb(packGlb(json, bin));
  assert.ok(mesh);
  assert.equal(mesh.indices.length, 3);
  const hit = raycastMesh(mesh, { origin: { x: 0.2, y: 0.2, z: 1 }, direction: { x: 0, y: 0, z: -1 } });
  assert.ok(hit);
  assert.ok(Math.abs(hit.point.z) < 1e-4);
});

function packGlb(json: object, bin: Uint8Array): Uint8Array {
  const text = JSON.stringify(json);
  const jsonBytes = (Buffer.byteLength(text) + 3) & ~3;
  const jsonChunk = Buffer.alloc(jsonBytes, 0x20);
  jsonChunk.write(text);
  const total = 12 + 8 + jsonBytes + 8 + bin.length;
  const glb = Buffer.alloc(total);
  glb.writeUInt32LE(0x46546c67, 0);
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(total, 8);
  glb.writeUInt32LE(jsonBytes, 12);
  glb.writeUInt32LE(0x4e4f534a, 16);
  jsonChunk.copy(glb, 20);
  const binStart = 20 + jsonBytes;
  glb.writeUInt32LE(bin.length, binStart);
  glb.writeUInt32LE(0x004e4942, binStart + 4);
  Buffer.from(bin.buffer, bin.byteOffset, bin.byteLength).copy(glb, binStart + 8);
  return new Uint8Array(glb.buffer, glb.byteOffset, glb.byteLength);
}
