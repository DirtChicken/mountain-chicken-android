import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { CLOSE_RANGE_OPTIONS, GEO_PROJ, assessAlignment, atlasLimitForPreset, boundsInGeo, centersFromReconstruction, centersFromShotsGeoJson, geoText, isRetryableOdmFailure, meshFrameOffset, optionsForPreset, pairCenters, shotsAreGeographic, stageFromOdmProgress, type OdmClient, type OdmInfo, type PoseRecord, type ProcessPreset } from "./odm.js";
import { buildTexturedGlb } from "./meshglb.js";
import { findText, pickBuffer, unzip } from "./zip.js";
import { applyChunk, JobStore, safeName, type JobState } from "./store.js";

export type GatewayOptions = {
  key: string;
  store: JobStore;
  odm: OdmClient;
  port?: number;
  /** Delays before each setup retry. Two entries means the first try plus two retries. */
  setupRetryMs?: number[];
};

export function createGateway(options: GatewayOptions) {
  const server = createServer(async (request, response) => {
    const started = Date.now();
    const pathOnly = (request.url ?? "/").split("?")[0] ?? "/";
    try {
      await route(options, request, response);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Gateway error";
      send(response, 400, { error: message });
    } finally {
      const ip = request.socket.remoteAddress ?? "-";
      console.log(`${request.method ?? "?"} ${pathOnly} ${response.statusCode} ${Date.now() - started}ms ${ip}`);
    }
  });
  return {
    server,
    listen: (port = options.port ?? 8787) => new Promise<number>((resolve) => {
      server.listen(port, "0.0.0.0", () => {
        const address = server.address();
        resolve(typeof address === "object" && address ? address.port : port);
      });
    }),
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

async function route(options: GatewayOptions, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", "http://gateway");
  if (request.method === "GET" && url.pathname === "/health") {
    const nodeodm = await options.odm.reachable();
    send(response, 200, { ok: true, service: "mountain-chicken-gateway", nodeodm: nodeodm ? "up" : "down" });
    return;
  }
  if (!authorized(request, options.key)) {
    send(response, 401, { error: "Missing or wrong app key" });
    return;
  }
  if (request.method === "GET" && url.pathname === "/v1/auth") {
    send(response, 200, { ok: true });
    return;
  }
  const photo = /^\/v1\/jobs\/([^/]+)\/photos\/([^/]+)$/.exec(url.pathname);
  const pose = /^\/v1\/jobs\/([^/]+)\/photos\/([^/]+)\/pose$/.exec(url.pathname);
  const job = /^\/v1\/jobs\/([^/]+)$/.exec(url.pathname);
  const model = /^\/v1\/jobs\/([^/]+)\/model\.glb$/.exec(url.pathname);
  const alignment = /^\/v1\/jobs\/([^/]+)\/alignment\.json$/.exec(url.pathname);
  if (request.method === "POST" && url.pathname === "/v1/jobs") {
    const created = options.store.create();
    const version = headerVersion(request);
    if (version) {
      created.appVersion = version;
      options.store.write(created);
    }
    send(response, 201, created);
    return;
  }
  if (photo && request.method === "GET") {
    const state = options.store.read(photo[1]);
    if (!state) return send(response, 404, { error: "No such job" });
    const name = safeName(decodeURIComponent(photo[2]));
    send(response, 200, state.photos[name] ?? { total: 0, received: 0, complete: false });
    return;
  }
  if (photo && request.method === "PUT") {
    await uploadChunk(options.store, photo[1], decodeURIComponent(photo[2]), request, response);
    return;
  }
  if (pose && request.method === "PUT") {
    await savePose(options.store, pose[1], decodeURIComponent(pose[2]), request, response);
    return;
  }
  if (job && request.method === "POST" && url.pathname.endsWith("/start") === false && request.method === "POST") {
    // handled below
  }
  const repackageMatch = request.method === "POST" ? /^\/v1\/jobs\/([^/]+)\/repackage$/.exec(url.pathname) : null;
  if (repackageMatch) {
    const state = options.store.find(decodeURIComponent(repackageMatch[1]));
    if (!state) return send(response, 404, { error: "No such job" });
    const rerun = url.searchParams.get("rerun") === "1";
    state.status = "queued";
    state.message = rerun || !state.taskId
      ? "Submitting the stored photos to NodeODM again."
      : "Packing the finished NodeODM model again.";
    options.store.write(state);
    const run = rerun || !state.taskId
      ? processJob(options, state)
      : repackageExisting(options, state);
    void run.catch((error: unknown) => {
      const latest = options.store.read(state.id) ?? state;
      latest.status = "failed";
      latest.message = error instanceof Error ? error.message : "Packaging failed";
      options.store.write(latest);
    });
    send(response, 202, options.store.read(state.id));
    return;
  }
  const reprocessMatch = request.method === "POST" ? /^\/v1\/jobs\/([^/]+)\/reprocess$/.exec(url.pathname) : null;
  if (reprocessMatch) {
    const state = options.store.find(decodeURIComponent(reprocessMatch[1]));
    if (!state) return send(response, 404, { error: "No such job" });
    await beginProcessing(options, state, request, url, response);
    return;
  }
  if (request.method === "POST" && /^\/v1\/jobs\/([^/]+)\/start$/.exec(url.pathname)) {
    const id = /^\/v1\/jobs\/([^/]+)\/start$/.exec(url.pathname)?.[1] ?? "";
    const state = options.store.read(id);
    if (!state) return send(response, 404, { error: "No such job" });
    await beginProcessing(options, state, request, url, response);
    return;
  }
  if (job && request.method === "GET") {
    const state = options.store.read(job[1]);
    if (!state) return send(response, 404, { error: "No such job" });
    send(response, 200, state);
    return;
  }
  if (model && request.method === "GET") {
    const path = options.store.modelPath(model[1]);
    if (!existsSync(path)) return send(response, 404, { error: "The model is not ready" });
    const bytes = readFileSync(path);
    response.writeHead(200, { "content-type": "model/gltf-binary", "content-length": bytes.length });
    response.end(bytes);
    return;
  }
  if (alignment && request.method === "GET") {
    const path = options.store.alignmentPath(alignment[1]);
    if (!existsSync(path)) return send(response, 404, { error: "Alignment is not ready" });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(readFileSync(path));
    return;
  }
  send(response, 404, { error: "Not found" });
}

function authorized(request: IncomingMessage, key: string): boolean {
  return request.headers.authorization === `Bearer ${key}`;
}

async function uploadChunk(store: JobStore, id: string, rawName: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const state = store.read(id);
  if (!state) return send(response, 404, { error: "No such job" });
  if (state.status !== "collecting") return send(response, 409, { error: "This job is already processing" });
  const name = safeName(rawName);
  const range = request.headers["content-range"];
  const match = typeof range === "string" ? /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range) : null;
  if (!match) return send(response, 400, { error: "Content-Range bytes start-end/total is required" });
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  const chunk = await readBody(request);
  if (chunk.length !== end - start + 1) return send(response, 400, { error: "Chunk length does not match Content-Range" });
  const path = store.photoPath(id, name);
  mkdirSync(dirname(path), { recursive: true });
  const existing = existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
  const applied = applyChunk(existing, start, chunk, total);
  writeFileSync(path, applied.bytes);
  state.photos[name] = { total, received: applied.received, complete: applied.received === total };
  state.message = `${Object.values(state.photos).filter((item) => item.complete).length} photos complete.`;
  store.write(state);
  send(response, 200, state.photos[name]);
}

function headerVersion(request: IncomingMessage): string {
  const value = request.headers["x-mc-version"];
  return typeof value === "string" ? value.slice(0, 32) : "";
}

function validMatrix(matrix: number[] | undefined): boolean {
  return Array.isArray(matrix) && matrix.length === 16 && matrix.every((value) => Number.isFinite(value));
}

function posedPhotoNames(state: JobState): string[] {
  return Object.entries(state.photos)
    .filter(([name, photo]) => photo.complete && validMatrix(state.poses[name]?.worldFromCamera))
    .map(([name]) => name);
}

async function beginProcessing(options: GatewayOptions, state: JobState, request: IncomingMessage, url: URL, response: ServerResponse): Promise<void> {
  if (state.status === "running") {
    send(response, 202, state);
    return;
  }
  if (state.status === "failed" || state.status === "complete") {
    state.taskId = null;
    state.progress = 0;
  }
  const raw = await readBody(request);
  let extra: { appVersion?: string; preset?: string; bounds?: { center?: number[]; radius?: number } } = {};
  if (raw.length) {
    try {
      extra = JSON.parse(raw.toString("utf8")) as typeof extra;
    } catch {
      extra = {};
    }
  }
  const preset: ProcessPreset = extra.preset === "quick" || url.searchParams.get("preset") === "quick" ? "quick" : "high";
  state.preset = preset;
  const version = extra.appVersion || headerVersion(request);
  if (version) state.appVersion = version.slice(0, 32);
  const center = extra.bounds?.center;
  const radius = extra.bounds?.radius;
  if (center && center.length === 3 && center.every((value) => Number.isFinite(value)) && typeof radius === "number" && radius > 0) {
    state.bounds = { center: [center[0], center[1], center[2]], radius };
  }
  const ready = posedPhotoNames(state);
  if (ready.length < 2) {
    const skipped = Object.values(state.photos).filter((item) => item.complete).length - ready.length;
    send(response, 409, { error: `Need at least two photos with a pose. ${skipped} photo${skipped === 1 ? "" : "s"} had no usable pose and will be left out.` });
    return;
  }
  state.status = "queued";
  state.message = `Handing ${ready.length} posed photos to NodeODM.`;
  options.store.write(state);
  void processJob(options, state).catch((error: unknown) => {
    const latest = options.store.read(state.id) ?? state;
    latest.status = "failed";
    latest.message = error instanceof Error ? error.message : "Processing failed";
    options.store.write(latest);
  });
  send(response, 202, options.store.read(state.id));
}

async function savePose(store: JobStore, id: string, rawName: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const state = store.read(id);
  if (!state) return send(response, 404, { error: "No such job" });
  const name = safeName(rawName);
  const pose = JSON.parse((await readBody(request)).toString("utf8")) as PoseRecord;
  if (!Array.isArray(pose.worldFromCamera) || pose.worldFromCamera.length !== 16) {
    return send(response, 400, { error: "Pose needs a 16-number worldFromCamera matrix" });
  }
  state.poses[name] = { ...pose, name };
  store.write(state);
  send(response, 200, { ok: true });
}

async function runUntilBuilt(
  options: GatewayOptions,
  job: JobState,
  files: { name: string; bytes: Buffer }[],
  retryMs: number[],
  taskOptions: { name: string; value: string }[],
): Promise<string> {
  const maxAttempts = retryMs.length + 1;
  let lastError = "NodeODM failed";
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) {
      job.status = "running";
      job.message = `NodeODM setup failed (${lastError}). Trying again (${attempt}/${retryMs.length}).`;
      options.store.write(job);
      await new Promise((resolve) => setTimeout(resolve, retryMs[attempt - 1] ?? 3000));
    }
    let taskId: string;
    try {
      taskId = await options.odm.createTask(files, taskOptions);
    } catch (error) {
      lastError = error instanceof Error ? error.message : "NodeODM could not be reached";
      if (attempt < maxAttempts - 1 && isRetryableOdmFailure({ thrown: error })) continue;
      throw new Error(lastError);
    }
    job.taskId = taskId;
    job.status = "running";
    job.message = "NodeODM is building a textured mesh.";
    options.store.write(job);
    const outcome = await pollTask(options, job, taskId);
    if (outcome.done) return taskId;
    lastError = outcome.error;
    if (attempt < maxAttempts - 1 && outcome.retry) continue;
    throw new Error(lastError);
  }
  throw new Error(lastError);
}

async function pollTask(options: GatewayOptions, job: JobState, taskId: string): Promise<{ done: true } | { done: false; retry: boolean; error: string }> {
  for (;;) {
    let info: OdmInfo;
    try {
      info = await options.odm.taskInfo(taskId);
    } catch (error) {
      const message = error instanceof Error ? error.message : "NodeODM could not be reached";
      return { done: false, retry: isRetryableOdmFailure({ thrown: error }), error: message };
    }
    job.progress = info.progress;
    job.stage = stageFromOdmProgress(info.progress);
    if (info.status === 30) {
      const error = info.error || "NodeODM failed";
      return { done: false, retry: isRetryableOdmFailure(info), error };
    }
    if (info.status === 40) return { done: true };
    job.message = `${job.stage} ${Math.round(info.progress)}%.`;
    options.store.write(job);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function processJob(options: GatewayOptions, job: JobState): Promise<void> {
  const names = posedPhotoNames(job);
  const files = names.map((name) => ({ name, bytes: readFileSync(options.store.photoPath(job.id, name)) }));
  const poses = names.map((name) => job.poses[name]).filter((pose): pose is PoseRecord => Boolean(pose));
  files.push({ name: "poses.json", bytes: Buffer.from(JSON.stringify(poses)) });
  if (poses.length) files.push({ name: "geo.txt", bytes: Buffer.from(geoText(poses)) });
  const taskOptions = optionsForPreset(job.preset, Boolean(job.bounds));
  const started = Date.now();
  job.report = { options: taskOptions, startedAt: new Date(started).toISOString() };
  const retryMs = options.setupRetryMs ?? [3000, 8000];
  const taskId = await runUntilBuilt(options, job, files, retryMs, taskOptions);
  const archive = await options.odm.downloadAll(taskId);
  writeFileSync(options.store.archivePath(job.id), archive);
  await writePackagedModel(options, job, archive, new Date(started).toISOString());
}

async function repackageExisting(options: GatewayOptions, job: JobState): Promise<void> {
  const stored = options.store.archivePath(job.id);
  if (!existsSync(stored) && !job.taskId) throw new Error("This job has no stored NodeODM result to pack again");
  job.status = "running";
  job.message = existsSync(stored) ? "Packing the stored NodeODM result again." : "Fetching the stored task, then packing it.";
  options.store.write(job);
  const archive = existsSync(stored) ? readFileSync(stored) : await options.odm.downloadAll(job.taskId!);
  if (!existsSync(stored)) writeFileSync(stored, archive);
  await writePackagedModel(options, job, archive, job.report?.startedAt ?? job.createdAt);
}

async function writePackagedModel(options: GatewayOptions, job: JobState, archive: Buffer, startedAt: string): Promise<void> {
  const filesInZip = unzip(archive);
  const objEntry = pickNamed(filesInZip, (name) => name.toLowerCase().endsWith(".obj"), (name, bytes) => (/textur/i.test(name) ? 1e12 : 0) + bytes.length);
  const obj = objEntry?.bytes.toString("utf8") ?? findText(filesInZip, ".obj");
  if (!obj) throw new Error("NodeODM finished without a textured OBJ");
  const texture = selectAtlas(filesInZip, obj);
  if (!texture) {
    throw new Error("NodeODM finished the mesh without a texture atlas. No PNG or JPEG map_Kd was in the result, so the model was not marked complete.");
  }
  const built = buildTexturedGlb(obj, new Uint8Array(texture), undefined, atlasLimitForPreset(job.preset), job.bounds ? boundsInGeo(job.bounds) : null);
  if (!built.textureWidth || !built.textureBytes) {
    throw new Error("The texture atlas could not be packed into the GLB.");
  }
  const modelPath = options.store.modelPath(job.id);
  mkdirSync(dirname(modelPath), { recursive: true });
  writeFileSync(modelPath, built.glb);
  const finished = Date.now();
  const centers = cameraCenters(filesInZip);
  const pairs = pairCenters(centers, job.poses);
  const fit = assessAlignment(pairs);
  const shipped = pairs.length >= 3 && !fit.trusted ? [] : pairs;
  writeFileSync(options.store.alignmentPath(job.id), JSON.stringify({ pairs: shipped, trusted: fit.trusted, scale: fit.scale, rms: fit.rms, reason: fit.reason }));
  const pieces = `${built.parts} pieces share one texture so each stays under the phone's 16-bit index limit.`;
  job.status = "complete";
  job.progress = 100;
  job.report = {
    ...job.report,
    options: job.report?.options ?? CLOSE_RANGE_OPTIONS,
    startedAt,
    finishedAt: new Date(finished).toISOString(),
    seconds: Math.round((finished - Date.parse(startedAt)) / 1000),
    glbBytes: built.glb.length,
    triangles: built.triangles,
    vertices: built.vertices,
    textureWidth: built.textureWidth,
    textureHeight: built.textureHeight,
    textureBytes: built.textureBytes,
    parts: built.parts,
    alignment: { trusted: fit.trusted, scale: fit.scale, rms: fit.rms, reason: fit.reason },
  };
  job.message = fit.trusted
    ? `Repacked model is ready to line up with the scan. ${pieces}`
    : `Repacked model is ready in the photogrammetry frame. The camera fit was not trusted${fit.reason ? ` (${fit.reason})` : ""}. ${pieces}`;
  options.store.write(job);
}

function cameraCenters(files: Map<string, Buffer>): { name: string; center: [number, number, number] }[] {
  let offset = null;
  let geographic = shotsAreGeographic(GEO_PROJ);
  for (const [name, bytes] of files) {
    if (/coords\.txt$/i.test(name)) offset = meshFrameOffset(bytes.toString("utf8"));
    if (/geo\.txt$/i.test(name)) {
      const header = bytes.toString("utf8").split(/\r?\n/).find((line) => line.trim());
      if (header) geographic = shotsAreGeographic(header);
    }
  }
  let best: { name: string; center: [number, number, number] }[] = [];
  for (const [name, bytes] of files) {
    if (!/reconstruction[^/]*\.json$/i.test(name)) continue;
    try {
      const centers = centersFromReconstruction(JSON.parse(bytes.toString("utf8")));
      if (centers.length > best.length) best = centers;
    } catch {
      // A broken sidecar does not hide a later reconstruction file.
    }
  }
  if (best.length) return best;
  for (const [name, bytes] of files) {
    if (!/shots\.geojson$/i.test(name)) continue;
    try {
      const centers = centersFromShotsGeoJson(JSON.parse(bytes.toString("utf8")), { offset, geographic });
      if (centers.length > best.length) best = centers;
    } catch {
      // Same as above.
    }
  }
  return best;
}

function selectAtlas(files: Map<string, Buffer>, objText: string): Buffer | null {
  const mtlName = /^mtllib\s+(.+)$/im.exec(objText)?.[1]?.trim();
  const mtl = (mtlName ? fileByName(files, mtlName) : null) ?? findTextBuffer(files, ".mtl");
  if (mtl) {
    const mapped = mapKdFile(mtl.toString("utf8"));
    if (mapped) {
      const bytes = fileByName(files, mapped);
      if (bytes) return bytes;
    }
  }
  return pickBuffer(
    files,
    (name) => /\.(png|jpe?g)$/i.test(name),
    (name, bytes) => (/textur|atlas|map_kd/i.test(name) ? 1e12 : 0) + bytes.length,
  );
}

function mapKdFile(mtl: string): string | null {
  for (const raw of mtl.split(/\r?\n/)) {
    const line = raw.trim();
    if (!/^map_kd\b/i.test(line)) continue;
    const image = [...line.split(/\s+/)].reverse().find((token) => /\.(png|jpe?g)$/i.test(token));
    if (image) return image;
  }
  return null;
}

function fileByName(files: Map<string, Buffer>, wanted: string): Buffer | null {
  const key = wanted.split(/[/\\]/).pop()?.toLowerCase();
  if (!key) return null;
  for (const [name, bytes] of files) {
    if ((name.split(/[/\\]/).pop() ?? "").toLowerCase() === key) return bytes;
  }
  return null;
}

function findTextBuffer(files: Map<string, Buffer>, suffix: string): Buffer | null {
  for (const [name, bytes] of files) {
    if (name.toLowerCase().endsWith(suffix)) return bytes;
  }
  return null;
}

function pickNamed(
  files: Map<string, Buffer>,
  accept: (name: string) => boolean,
  rank: (name: string, bytes: Buffer) => number,
): { name: string; bytes: Buffer } | null {
  let best: { name: string; bytes: Buffer } | null = null;
  let score = -Infinity;
  for (const [name, bytes] of files) {
    if (!accept(name)) continue;
    const next = rank(name, bytes);
    if (next >= score) {
      score = next;
      best = { name, bytes };
    }
  }
  return best;
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(json) });
  response.end(json);
}

export function fileSize(path: string): number {
  return statSync(path).size;
}
