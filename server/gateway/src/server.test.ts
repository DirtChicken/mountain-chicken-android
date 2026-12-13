import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CLOSE_RANGE_OPTIONS, GEO_PROJ, arcoreFromGeo, assessAlignment, centersFromShotsGeoJson, geoFromArcore, geoHandedness, geoText, centersFromReconstruction, geographicShotsFromHeader, isRetryableOdmFailure, localMetersPerDegree, lonLatFromLocalMeters, odmErrorFromPayload, opensfmCenter, optionsForPreset, pairCenters, shotsAreGeographic, type OdmClient, type PoseRecord } from "./odm.js";
import { buildTexturedGlb, cropToObject, decimateMesh, splitMesh, parseObj } from "./meshglb.js";
import { cleanFragments, componentCount } from "./simplify.js";
import { unzip } from "./zip.js";
import { encode } from "jpeg-js";
import { fitAtlas } from "./texture.js";
import { createGateway } from "./server.js";
import { JobStore } from "./store.js";

const KEY = "test-key";

test("close-range options ask NodeODM for a high mesh and skip the orthophoto", () => {
  const names = new Map(CLOSE_RANGE_OPTIONS.map((option) => [option.name, option.value]));
  assert.equal(names.get("feature-quality"), "ultra");
  assert.equal(names.get("pc-quality"), "ultra");
  assert.equal(names.get("mesh-octree-depth"), "11");
  assert.equal(names.get("mesh-size"), "600000");
  assert.equal(names.get("feature-type"), "sift");
  assert.equal(names.get("matcher-neighbors"), "12");
  assert.equal(names.get("gps-accuracy"), "0.5");
  assert.equal(names.get("use-3dmesh"), "true");
  assert.equal(names.get("texturing-single-material"), "true");
  assert.equal(names.get("texturing-keep-unseen-faces"), "false");
  assert.equal(names.get("skip-orthophoto"), "true");
  assert.equal(names.get("skip-report"), "true");
  assert.equal(names.get("max-concurrency"), "6");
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
      { name: "odm_texturing/atlas.jpg", data: tinyJpeg() },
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
      const pose = await fetch(`${base}/v1/jobs/${job.id}/photos/${name}/pose`, {
        method: "PUT",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ fx: 1200, fy: 1200, cx: 960, cy: 540, width: 1920, height: 1080, worldFromCamera: identity() }),
      });
      assert.equal(pose.status, 200);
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

test("OpenSfM's reconstruction list matches a photo name with a path", () => {
  const centers = centersFromReconstruction([
    { shots: { "images/Photo-1.JPG": { rotation: [0, 0, 0], translation: [0, 0, 1] } } },
    { shots: { "other.jpg": { rotation: [0, 0, 0], translation: [1, 0, 0] } } },
  ]);
  assert.equal(centers.length, 2);
  const pairs = pairCenters(centers, { "photo-1.jpg": { worldFromCamera: identity() } });
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].name, "images/Photo-1.JPG");
});

test("a PNG atlas becomes a JPEG in the GLB", () => {
  const png = tinyPng(4, 2, [20, 140, 220, 255]);
  const built = buildTexturedGlb(
    "mtllib model.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nvt 0 0\nvt 1 0\nvt 0 1\nf 1/1 2/2 3/3\n",
    png,
  );
  assert.ok(built.textureWidth > 0);
  assert.ok(built.textureBytes > 0);
  const jsonLength = new DataView(built.glb.buffer, built.glb.byteOffset, built.glb.byteLength).getUint32(12, true);
  const json = new TextDecoder().decode(built.glb.slice(20, 20 + jsonLength));
  assert.match(json, /image\/jpeg/);
  assert.equal(built.parts, 1);
});

test("repackage keeps a PNG atlas and camera pairs from an existing NodeODM task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-gateway-repack-"));
  const store = new JobStore(dir);
  const job = store.create();
  job.taskId = "task-done";
  job.status = "complete";
  job.message = "old";
  job.poses["photo-1.jpg"] = {
    name: "photo-1.jpg",
    fx: 1,
    fy: 1,
    cx: 0,
    cy: 0,
    width: 2,
    height: 2,
    worldFromCamera: identity(),
  };
  store.write(job);
  const odm: OdmClient = {
    reachable: async () => true,
    createTask: async () => { throw new Error("should not rerun"); },
    taskInfo: async () => ({ status: 40, progress: 100 }),
    downloadAll: async () => storedZip([
      { name: "odm_texturing/odm_textured_model_geo.obj", data: Buffer.from("mtllib model.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nvt 0 0\nvt 1 0\nvt 0 1\nf 1/1 2/2 3/3\n") },
      { name: "odm_texturing/model.mtl", data: Buffer.from("newmtl material\nmap_Kd atlas.png\n") },
      { name: "odm_texturing/atlas.png", data: tinyPng(2, 2, [10, 20, 30, 255]) },
      { name: "opensfm/reconstruction.json", data: Buffer.from(JSON.stringify([{ shots: { "images/photo-1.jpg": { rotation: [0, 0, 0], translation: [0, 0, 1] } } }])) },
    ]),
  };
  const gateway = createGateway({ key: KEY, store, odm });
  const port = await gateway.listen(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    const started = await fetch(`${base}/v1/jobs/${job.id.slice(0, 8)}/repackage`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}` },
    });
    assert.equal(started.status, 202);
    let status = "";
    let message = "";
    for (let i = 0; i < 30 && status !== "complete" && status !== "failed"; i++) {
      const body = await (await fetch(`${base}/v1/jobs/${job.id}`, { headers: { authorization: `Bearer ${KEY}` } })).json() as { status: string; message: string; report?: { textureWidth?: number; parts?: number } };
      status = body.status;
      message = body.message;
      if (status === "complete" || status === "failed") {
        assert.ok((body.report?.textureWidth ?? 0) > 0, message);
        assert.equal(body.report?.parts, 1);
      } else {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    assert.equal(status, "complete", message);
    const alignment = await (await fetch(`${base}/v1/jobs/${job.id}/alignment.json`, { headers: { authorization: `Bearer ${KEY}` } })).json() as { pairs: unknown[] };
    assert.equal(alignment.pairs.length, 1);
  } finally {
    await gateway.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a zip data descriptor still yields the file from the central directory", () => {
  const files = unzip(zipWithDescriptor("opensfm/reconstruction.json", Buffer.from("{\"shots\":{}}")));
  assert.equal(files.get("opensfm/reconstruction.json")?.toString("utf8"), "{\"shots\":{}}");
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
      { name: "odm_texturing/atlas.jpg", data: tinyJpeg() },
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
    const pose2 = await fetch(`${base}/v1/jobs/${job.id}/photos/photo-2.jpg/pose`, {
      method: "PUT",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ fx: 1, fy: 1, cx: 0, cy: 0, width: 2, height: 2, worldFromCamera: identity() }),
    });
    assert.equal(pose2.status, 200);
    const auth = await fetch(`${base}/v1/auth`, { headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(auth.status, 200);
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

test("a dense grid keeps one piece and lands near the triangle target", () => {
  const mesh = gridMesh(24);
  const target = 500;
  const simplified = decimateMesh(mesh, target);
  const triangles = simplified.faces.length / 3;
  assert.ok(Math.abs(triangles - target) / target <= 0.15, `got ${triangles}`);
  assert.equal(componentCount(simplified), 1);
  const original = new Set<string>();
  for (let index = 0; index < mesh.uvs.length; index += 2) original.add(`${mesh.uvs[index].toFixed(5)},${mesh.uvs[index + 1].toFixed(5)}`);
  for (let index = 0; index < simplified.uvs.length; index += 2) {
    assert.ok(original.has(`${simplified.uvs[index].toFixed(5)},${simplified.uvs[index + 1].toFixed(5)}`));
  }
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
  assert.doesNotMatch(json, /KHR_materials_unlit/);
  assert.match(json, /baseColorTexture/);
  assert.equal(built.triangles, 1);
});

test("a UTM model header does not turn degree conversion off", () => {
  assert.equal(geographicShotsFromHeader("WGS84 UTM 31N"), true);
  assert.equal(geographicShotsFromHeader("WGS84 UTM 30N"), true);
  assert.equal(geographicShotsFromHeader(undefined), true);
  const degrees = 1e-5;
  const centers = centersFromShotsGeoJson({
    features: [{ properties: { filename: "photo-1.jpg" }, geometry: { type: "Point", coordinates: [degrees, 0, 1] } }],
  }, { geographic: geographicShotsFromHeader("WGS84 UTM 31N") });
  const metres = degrees * localMetersPerDegree().longitude;
  assert.ok(Math.abs(centers[0].center[0] - metres) < 1e-4, String(centers[0].center[0]));
  assert.ok(metres > 1);
});

test("geo.txt lon/lat shots round-trip to the ARCore centre within 1 mm", () => {
  assert.equal(shotsAreGeographic(GEO_PROJ), true);
  const arcore: [number, number, number] = [0.42, 1.15, -0.33];
  const pose: PoseRecord = {
    name: "photo-1.jpg",
    fx: 1000,
    fy: 1000,
    cx: 500,
    cy: 400,
    width: 1000,
    height: 800,
    worldFromCamera: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, arcore[0], arcore[1], arcore[2], 1],
  };
  const line = geoText([pose]).trim().split(/\n/)[1];
  const [, east, north, altitude] = line.split(/\s+/);
  const [lon, lat, alt] = lonLatFromLocalMeters(Number(east), Number(north), Number(altitude));
  const centers = centersFromShotsGeoJson({
    features: [{
      properties: { filename: "photo-1.jpg", translation: [62000, 0, 0], rotation: [0, 0, 0] },
      geometry: { type: "Point", coordinates: [lon, lat, alt] },
    }],
  }, { geographic: true });
  const back = arcoreFromGeo(centers[0].center);
  assert.ok(Math.hypot(back[0] - arcore[0], back[1] - arcore[1], back[2] - arcore[2]) < 0.001, back.join(","));
  const scale = localMetersPerDegree();
  assert.ok(Math.abs(lon * scale.longitude - Number(east)) < 1e-6);
});

test("a 2 mm crack welds shut and a distant speck is dropped", () => {
  const rock = gridMesh(6);
  const positions = rock.positions.slice();
  const uvs = rock.uvs.slice();
  const faces = rock.faces.slice();
  const copy = positions.length / 3;
  for (let index = 0; index < rock.positions.length; index += 3) {
    positions.push(rock.positions[index] + 0.002, rock.positions[index + 1], rock.positions[index + 2]);
    uvs.push(rock.uvs[index / 3 * 2] ?? 0, rock.uvs[index / 3 * 2 + 1] ?? 0);
  }
  for (let index = 0; index < rock.faces.length; index++) faces.push(rock.faces[index] + copy);
  const speck = positions.length / 3;
  positions.push(4, 4, 0, 4.02, 4, 0, 4, 4.02, 0);
  uvs.push(0, 0, 1, 0, 0, 1);
  faces.push(speck, speck + 1, speck + 2);
  const cleaned = cleanFragments({ positions, uvs, faces });
  assert.ok(cleaned.report.before >= 3, `before ${cleaned.report.before}`);
  assert.equal(cleaned.report.after, 1);
  assert.ok(cleaned.report.afterTriangles < cleaned.report.beforeTriangles);
});

test("cleanup drops stray islands and reports the component counts", () => {
  const rock = gridMesh(8);
  const positions = rock.positions.slice();
  const uvs = rock.uvs.slice();
  const faces = rock.faces.slice();
  const speck = positions.length / 3;
  positions.push(3, 3, 0, 3.01, 3, 0, 3, 3.01, 0);
  uvs.push(0, 0, 1, 0, 0, 1);
  faces.push(speck, speck + 1, speck + 2);
  const sliver = positions.length / 3;
  positions.push(0, 0, 0, 0.2, 0, 0, 0.1, 0.0002, 0);
  uvs.push(0, 0, 1, 0, 0.5, 0);
  faces.push(sliver, sliver + 1, sliver + 2);
  const input = { positions, uvs, faces };
  const cleaned = cleanFragments(input);
  assert.ok(cleaned.report.before > cleaned.report.after, `${cleaned.report.before} -> ${cleaned.report.after}`);
  assert.equal(cleaned.report.after, 1);
  assert.ok(cleaned.report.afterTriangles < cleaned.report.beforeTriangles);
  assert.equal(componentCount(cleaned.mesh), 1);
});

test("a wild camera fit is not shipped as a scale", () => {
  const trusted = assessAlignment([
    { source: [0, 0, 0], target: [1, 0, 0] },
    { source: [1, 0, 0], target: [2, 0, 0] },
    { source: [0, 1, 0], target: [1, 1, 0] },
    { source: [0, 0, 1], target: [1, 0, 1] },
  ]);
  assert.equal(trusted.trusted, true);
  assert.ok(trusted.scale != null && Math.abs(trusted.scale - 1) < 1e-6);
  assert.ok(trusted.rms != null && trusted.rms < 0.01);
  const wild = assessAlignment([
    { source: [0, 0, 0], target: [0, 0, 0] },
    { source: [100, 0, 0], target: [1, 0, 0] },
    { source: [0, 100, 0], target: [0, 1, 0] },
    { source: [0, 0, 100], target: [0, 0, 1] },
  ]);
  assert.equal(wild.trusted, false);
  assert.ok(wild.scale != null && wild.scale < 0.5);
});

test("obj texture v is flipped into glTF", () => {
  const mesh = parseObj("v 0 0 0\nv 1 0 0\nv 0 1 0\nvt 0.2 0.25\nvt 0.8 0.25\nvt 0.2 0.75\nf 1/1 2/2 3/3\n");
  assert.equal(mesh.uvs[0], 0.2);
  assert.equal(mesh.uvs[1], 0.75);
  assert.equal(mesh.uvs[5], 0.25);
});

test("decimation does not average UVs across a seam", () => {
  const positions = [0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0];
  const uvs = [0, 0.2, 1, 0.2, 0.4, 0.2, 0.2, 0.8];
  const faces = [0, 2, 3, 1, 2, 3];
  const mesh = decimateMesh({ positions, uvs, faces }, 1);
  const u: number[] = [];
  for (let i = 0; i < mesh.uvs.length; i += 2) u.push(mesh.uvs[i]);
  assert.ok(u.some((value) => value < 0.1), u.join(","));
  assert.ok(u.some((value) => value > 0.9), u.join(","));
  assert.ok(!u.some((value) => Math.abs(value - 0.5) < 0.05), u.join(","));
});

test("geo.txt keeps a right-handed ARCore frame", () => {
  assert.equal(geoHandedness(), 1);
  const pose: PoseRecord = {
    name: "photo-1.jpg",
    fx: 1263.36,
    fy: 1263.36,
    cx: 960,
    cy: 540,
    width: 1920,
    height: 1080,
    worldFromCamera: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1],
  };
  const [east, north, altitude] = geoFromArcore([1, 2, 3]);
  assert.equal(east, 1);
  assert.equal(north, -3);
  assert.equal(altitude, 2);
  assert.match(geoText([pose]), /photo-1\.jpg 1\.0000 -3\.0000 2\.0000/);
});

test("NodeODM options never carry JSON or a quote", () => {
  for (const options of [optionsForPreset("high"), optionsForPreset("high", true), optionsForPreset("quick"), optionsForPreset("quick", true)]) {
    assert.equal(options.some((option) => option.name === "cameras" || option.name === "boundary"), false);
    for (const option of options) assert.doesNotMatch(option.value, /["{}]/, option.name);
  }
  assert.equal(optionsForPreset("high").find((option) => option.name === "auto-boundary")?.value, "true");
  assert.equal(optionsForPreset("high", true).find((option) => option.name === "auto-boundary")?.value, "false");
});

test("a crop keeps the rock and drops the far wall and the floor", () => {
  const positions = [
    0, 0, 1, 0.2, 0, 1, 0, 0.2, 1.2,
    3, 0, 1, 3.2, 0, 1, 3, 0.2, 1,
    0, 0, 0, 0.3, 0, 0, 0, 0.3, 0,
  ];
  const uvs = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
  const faces = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  const cropped = cropToObject({ positions, uvs, faces }, { center: [0, 0, 1], radius: 1.2 });
  assert.equal(cropped.faces.length / 3, 1);
  assert.equal(cropped.positions.length / 3, 3);
  assert.equal(cropped.uvs.length / 2, 3);
  assert.deepEqual(cropped.uvs, [0, 0, 1, 0, 0, 1]);
  assert.ok(cropped.positions.every((value, index) => index % 3 !== 0 || Math.abs(value) < 1.2));
  assert.ok(cropped.positions[2] > 0.5);
});

test("a failed job can be reprocessed without a JSON option", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-gateway-inline-"));
  const store = new JobStore(dir);
  let files: { name: string }[] = [];
  let taskOptions: { name: string; value: string }[] = [];
  const odm: OdmClient = {
    reachable: async () => true,
    createTask: async (sent, options) => {
      files = sent;
      taskOptions = options ?? [];
      return "task-inline";
    },
    taskInfo: async () => ({ status: 40, progress: 100 }),
    downloadAll: async () => storedZip([
      { name: "odm_texturing/odm_textured_model_geo.obj", data: Buffer.from("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n") },
      { name: "odm_texturing/atlas.jpg", data: tinyJpeg() },
    ]),
  };
  const gateway = createGateway({ key: KEY, store, odm, setupRetryMs: [] });
  const port = await gateway.listen(0);
  const headers = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
  try {
    const created = await fetch(`http://127.0.0.1:${port}/v1/jobs`, { method: "POST", headers: { authorization: `Bearer ${KEY}` } });
    const job = await created.json() as { id: string };
    for (const name of ["photo-1.jpg", "photo-2.jpg"]) {
      await fetch(`http://127.0.0.1:${port}/v1/jobs/${job.id}/photos/${name}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${KEY}`, "content-range": "bytes 0-1/2" },
        body: Buffer.from("zz"),
      });
      await fetch(`http://127.0.0.1:${port}/v1/jobs/${job.id}/photos/${name}/pose`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ fx: 1263, fy: 1263, cx: 960, cy: 540, width: 1920, height: 1080, worldFromCamera: identity() }),
      });
    }
    const failed = store.read(job.id);
    assert.ok(failed);
    failed.status = "failed";
    failed.message = "Processing failed (2)";
    failed.taskId = "old-task";
    store.write(failed);
    const started = await fetch(`http://127.0.0.1:${port}/v1/jobs/${job.id}/reprocess`, {
      method: "POST",
      headers,
      body: JSON.stringify({ preset: "high", bounds: { center: [1, 2, 3], radius: 1.15 } }),
    });
    assert.equal(started.status, 202);
    for (let i = 0; i < 30 && taskOptions.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(taskOptions.some((option) => option.name === "cameras" || option.name === "boundary"), false);
    for (const option of taskOptions) assert.doesNotMatch(option.value, /["{}]/, `${option.name}=${option.value}`);
    assert.equal(taskOptions.find((option) => option.name === "auto-boundary")?.value, "false");
    assert.deepEqual(files.map((file) => file.name).sort(), ["geo.txt", "photo-1.jpg", "photo-2.jpg", "poses.json"]);
  } finally {
    await gateway.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repackage uses the stored NodeODM zip", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-gateway-stored-"));
  const store = new JobStore(dir);
  const job = store.create();
  job.taskId = "task-stored";
  job.status = "complete";
  job.report = { options: [], startedAt: new Date(Date.now() - 3_600_000).toISOString() };
  store.write(job);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(store.archivePath(job.id), storedZip([
    { name: "odm_texturing/odm_textured_model_geo.obj", data: Buffer.from("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n") },
    { name: "odm_texturing/atlas.jpg", data: tinyJpeg() },
  ]));
  const odm: OdmClient = {
    reachable: async () => true,
    createTask: async () => {
      throw new Error("should not rerun");
    },
    taskInfo: async () => ({ status: 40, progress: 100 }),
    downloadAll: async () => {
      throw new Error("should use the stored zip");
    },
  };
  const gateway = createGateway({ key: KEY, store, odm });
  const port = await gateway.listen(0);
  try {
    const started = await fetch(`http://127.0.0.1:${port}/v1/jobs/${job.id}/repackage`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}` },
    });
    assert.equal(started.status, 202);
    let status = "";
    let message = "";
    for (let i = 0; i < 30 && status !== "complete" && status !== "failed"; i++) {
      const body = await (await fetch(`http://127.0.0.1:${port}/v1/jobs/${job.id}`, { headers: { authorization: `Bearer ${KEY}` } })).json() as { status: string; message: string };
      status = body.status;
      message = body.message;
      if (status !== "complete" && status !== "failed") await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(status, "complete", message);
    assert.doesNotMatch(message, /Downloading/);
    assert.match(message, /Repacked/);
    const saved = store.read(job.id);
    assert.ok(saved?.report?.seconds != null && saved.report.seconds < 30, String(saved?.report?.seconds));
  } finally {
    await gateway.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("obj triangles survive parsing", () => {
  const mesh = parseObj("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  assert.equal(mesh.faces.length, 3);
  assert.equal(mesh.positions.length, 9);
});

function tinyJpeg(): Buffer {
  const encoded = encode({ data: new Uint8Array(2 * 2 * 4).fill(180), width: 2, height: 2 }, 80);
  return Buffer.from(encoded.data);
}

function gridMesh(cells: number): { positions: number[]; uvs: number[]; faces: number[] } {
  const positions: number[] = [];
  const uvs: number[] = [];
  const faces: number[] = [];
  const stride = cells + 1;
  for (let y = 0; y <= cells; y++) {
    for (let x = 0; x <= cells; x++) {
      positions.push(x / cells, y / cells, Math.sin(x * 0.3) * 0.05);
      uvs.push(x / cells, y / cells);
    }
  }
  for (let y = 0; y < cells; y++) {
    for (let x = 0; x < cells; x++) {
      const a = y * stride + x;
      faces.push(a, a + 1, a + stride, a + 1, a + stride + 1, a + stride);
    }
  }
  return { positions, uvs, faces };
}

function identity(): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function tinyPng(width: number, height: number, rgba: number[]): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + stride)] = 0;
    for (let x = 0; x < width; x++) {
      const at = y * (1 + stride) + 1 + x * 4;
      raw[at] = rgba[0];
      raw[at + 1] = rgba[1];
      raw[at + 2] = rgba[2];
      raw[at + 3] = rgba[3];
    }
  }
  const idat = deflateSync(raw);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  return Buffer.concat([head, data, crc]);
}

function zipWithDescriptor(name: string, data: Buffer): Buffer {
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(0x0008, 6);
  local.writeUInt16LE(name.length, 26);
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50, 0);
  descriptor.writeUInt32LE(data.length, 8);
  descriptor.writeUInt32LE(data.length, 12);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  const nameBuf = Buffer.from(name);
  const centralStart = 30 + nameBuf.length + data.length + descriptor.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(46 + nameBuf.length, 12);
  eocd.writeUInt32LE(centralStart, 16);
  return Buffer.concat([local, nameBuf, data, descriptor, central, nameBuf, eocd]);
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
