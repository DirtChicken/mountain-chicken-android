import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CLOSE_RANGE_OPTIONS, isRetryableOdmFailure, odmErrorFromPayload, opensfmCenter, type OdmClient } from "./odm.js";
import { buildTexturedGlb, decimateMesh, splitMesh, parseObj } from "./meshglb.js";
import { encode } from "jpeg-js";
import { fitAtlas } from "./texture.js";
import { createGateway } from "./server.js";
import { JobStore } from "./store.js";

const KEY = "test-key";

test("close-range options ask NodeODM for a high mesh and skip the orthophoto", () => {
  const names = new Map(CLOSE_RANGE_OPTIONS.map((option) => [option.name, option.value]));
  assert.equal(names.get("feature-quality"), "high");
  assert.equal(names.get("pc-quality"), "high");
  assert.equal(names.get("mesh-octree-depth"), "11");
  assert.equal(names.get("mesh-size"), "200000");
  assert.equal(names.get("use-3dmesh"), "true");
  assert.equal(names.get("texturing-single-material"), "true");
  assert.equal(names.get("texturing-keep-unseen-faces"), "false");
  assert.equal(names.get("skip-orthophoto"), "true");
  assert.equal(names.get("skip-report"), "true");
  assert.equal(names.get("max-concurrency"), "4");
});

test("NodeODM's errorMessage is the text the phone should show", () => {
  assert.equal(
    odmErrorFromPayload({ status: { code: 30, errorMessage: "ENOTDIR: not a directory, scandir 'data/x/images'" }, error: "NodeODM failed" }),
    "ENOTDIR: not a directory, scandir 'data/x/images'",
  );
  assert.equal(odmErrorFromPayload({ error: "disk full" }), "disk full");
  assert.equal(isRetryableOdmFailure({ status: 30, processingTime: -1, error: "Cannot move tmp/abc retrying" }), true);
  assert.equal(isRetryableOdmFailure({ thrown: new Error("fetch failed") }), true);
  assert.equal(isRetryableOdmFailure({ status: 30, processingTime: 12000, error: "out of memory" }), false);
});

test("a NodeODM setup failure is handed off again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-gateway-retry-"));
  let creates = 0;
  const odm: OdmClient = {
    reachable: async () => true,
    createTask: async () => {
      creates += 1;
      if (creates === 1) throw new Error("ENOTDIR: not a directory, scandir 'data/abc/images'");
      return "task-ok";
    },
    taskInfo: async (uuid) => uuid === "task-ok"
      ? { status: 40, progress: 100 }
      : { status: 30, progress: 0, processingTime: -1, error: "ENOTDIR: not a directory" },
    downloadAll: async () => storedZip([
      { name: "odm_texturing/odm_textured_model_geo.obj", data: Buffer.from("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n") },
    ]),
  };
  const gateway = createGateway({ key: KEY, store: new JobStore(dir), odm, setupRetryMs: [0, 0] });
  const port = await gateway.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${KEY}` };
  try {
    const created = await fetch(`${base}/v1/jobs`, { method: "POST", headers });
    const job = await created.json() as { id: string };
    for (const name of ["photo-1.jpg", "photo-2.jpg"]) {
      const put = await fetch(`${base}/v1/jobs/${job.id}/photos/${name}`, {
        method: "PUT",
        headers: { ...headers, "content-range": "bytes 0-1/2" },
        body: Buffer.from("zz"),
      });
      assert.equal(put.status, 200);
    }
    const started = await fetch(`${base}/v1/jobs/${job.id}/start`, { method: "POST", headers });
    assert.equal(started.status, 202);
    let status = "";
    let message = "";
    for (let i = 0; i < 30 && status !== "complete" && status !== "failed"; i++) {
      const current = await fetch(`${base}/v1/jobs/${job.id}`, { headers });
      const body = await current.json() as { status: string; message: string };
      status = body.status;
      message = body.message;
      if (status !== "complete" && status !== "failed") await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(status, "complete", message);
    assert.equal(creates, 2);
  } finally {
    await gateway.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a mesh with too many vertices is split into 16-bit pieces", () => {
  const positions = [];
  const uvs = [];
  const faces = [];
  for (let i = 0; i < 10; i++) {
    positions.push(i, 0, 0);
    uvs.push(0, 0);
  }
  for (let i = 0; i < 8; i++) faces.push(i, i + 1, i + 2);
  const parts = splitMesh({ positions, uvs, faces }, 4);
  assert.ok(parts.length > 1);
  for (const part of parts) {
    assert.ok(part.positions.length / 3 <= 4);
    assert.ok(Math.max(...part.indices) < 4);
    assert.equal(part.indices.BYTES_PER_ELEMENT, 2);
  }
});

test("gateway requires the app key, resumes a photo, and rejects a skipped chunk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-gateway-"));
  const odm: OdmClient = {
    reachable: async () => true,
    createTask: async () => "task-1",
    taskInfo: async () => ({ status: 40, progress: 100 }),
    downloadAll: async () => storedZip([
      { name: "odm_texturing/odm_textured_model_geo.obj", data: Buffer.from("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n") },
      { name: "opensfm/reconstruction.json", data: Buffer.from(JSON.stringify({
        shots: { "photo-1.jpg": { rotation: [0, 0, 0], translation: [0, 0, 0] } },
      })) },
    ]),
  };
  const gateway = createGateway({ key: KEY, store: new JobStore(dir), odm });
  const port = await gateway.listen(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const locked = await fetch(`${base}/v1/jobs`);
    assert.equal(locked.status, 401);
    const created = await fetch(`${base}/v1/jobs`, { method: "POST", headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(created.status, 201);
    const job = await created.json() as { id: string };
    const first = await fetch(`${base}/v1/jobs/${job.id}/photos/photo-1.jpg`, {
      method: "PUT",
      headers: { authorization: `Bearer ${KEY}`, "content-range": "bytes 0-3/8" },
      body: Buffer.from("abcd"),
    });
    assert.equal(first.status, 200);
    const status = await fetch(`${base}/v1/jobs/${job.id}/photos/photo-1.jpg`, { headers: { authorization: `Bearer ${KEY}` } });
    assert.deepEqual(await status.json(), { total: 8, received: 4, complete: false });
    const skipped = await fetch(`${base}/v1/jobs/${job.id}/photos/photo-1.jpg`, {
      method: "PUT",
      headers: { authorization: `Bearer ${KEY}`, "content-range": "bytes 6-7/8" },
      body: Buffer.from("gh"),
    });
    assert.equal(skipped.status, 400);
    const second = await fetch(`${base}/v1/jobs/${job.id}/photos/photo-1.jpg`, {
      method: "PUT",
      headers: { authorization: `Bearer ${KEY}`, "content-range": "bytes 4-7/8" },
      body: Buffer.from("efgh"),
    });
    assert.equal(second.status, 200);
    assert.equal((await second.json() as { complete: boolean }).complete, true);
    const pose = await fetch(`${base}/v1/jobs/${job.id}/photos/photo-1.jpg/pose`, {
      method: "PUT",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ fx: 1, fy: 1, cx: 0, cy: 0, width: 2, height: 2, worldFromCamera: identity() }),
    });
    assert.equal(pose.status, 200);
    const other = await fetch(`${base}/v1/jobs/${job.id}/photos/photo-2.jpg`, {
      method: "PUT",
      headers: { authorization: `Bearer ${KEY}`, "content-range": "bytes 0-1/2" },
      body: Buffer.from("zz"),
    });
    assert.equal(other.status, 200);
    const started = await fetch(`${base}/v1/jobs/${job.id}/start`, { method: "POST", headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(started.status, 202);
    let done = false;
    for (let i = 0; i < 20 && !done; i++) {
      const current = await fetch(`${base}/v1/jobs/${job.id}`, { headers: { authorization: `Bearer ${KEY}` } });
      const body = await current.json() as { status: string };
      done = body.status === "complete" || body.status === "failed";
      if (!done) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const finished = await fetch(`${base}/v1/jobs/${job.id}`, { headers: { authorization: `Bearer ${KEY}` } });
    const finalBody = await finished.json() as { status: string; message: string };
    assert.equal(finalBody.status, "complete", finalBody.message);
    const model = await fetch(`${base}/v1/jobs/${job.id}/model.glb`, { headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(model.status, 200);
    const bytes = new Uint8Array(await model.arrayBuffer());
    assert.equal(String.fromCharCode(...bytes.slice(0, 4)), "glTF");
  } finally {
    await gateway.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an identity OpenSfM pose sits at the origin", () => {
  const center = opensfmCenter([0, 0, 0], [0, 0, 0]);
  assert.ok(center);
  assert.equal(center[0] + 0, 0);
  assert.equal(center[1] + 0, 0);
  assert.equal(center[2] + 0, 0);
});

test("a dense sheet is decimated under the phone triangle cap and the atlas is unlit", () => {
  const positions = [];
  const uvs = [];
  const faces = [];
  const n = 40;
  for (let y = 0; y <= n; y++) {
    for (let x = 0; x <= n; x++) {
      positions.push(x * 0.01, y * 0.01, 0);
      uvs.push(x / n, y / n);
    }
  }
  const row = n + 1;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const a = y * row + x;
      faces.push(a, a + 1, a + row, a + 1, a + row + 1, a + row);
    }
  }
  const mesh = decimateMesh({ positions, uvs, faces }, 200);
  assert.ok(mesh.faces.length / 3 <= 200);
  assert.ok(mesh.faces.length >= 3);
  assert.equal(mesh.uvs.length / 2, mesh.positions.length / 3);
  const jpeg = encode({ data: new Uint8Array(16 * 16 * 4).fill(180), width: 16, height: 16 }, 80);
  const fitted = fitAtlas(jpeg.data instanceof Uint8Array ? jpeg.data : Uint8Array.from(jpeg.data), 8);
  assert.ok(fitted.width <= 8 && fitted.height <= 8);
  const built = buildTexturedGlb("v 0 0 0\nv 1 0 0\nv 0 1 0\nvt 0 0\nvt 1 0\nvt 0 1\nf 1/1 2/2 3/3\n", fitted.bytes);
  const jsonLength = new DataView(built.glb.buffer, built.glb.byteOffset, built.glb.byteLength).getUint32(12, true);
  const json = new TextDecoder().decode(built.glb.slice(20, 20 + jsonLength));
  assert.match(json, /KHR_materials_unlit/);
  assert.equal(built.triangles, 1);
});

test("obj triangles survive parsing", () => {
  const mesh = parseObj("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  assert.equal(mesh.faces.length, 3);
  assert.equal(mesh.positions.length, 9);
});

function identity(): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function storedZip(files: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  for (const file of files) {
    const name = Buffer.from(file.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(file.data.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, file.data);
  }
  return Buffer.concat(parts);
}
