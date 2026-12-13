/**
 * Shared close-range settings. gps-accuracy is the ARCore geo.txt prior in meters.
 * feature-type sift is the GPU extractor in the NodeODM GPU image.
 * matcher-neighbors stops OpenSfM matching every photo to every other photo.
 */
const SHARED_OPTIONS: { name: string; value: string }[] = [
  { name: "feature-type", value: "sift" },
  { name: "use-3dmesh", value: "true" },
  { name: "texturing-single-material", value: "true" },
  { name: "texturing-keep-unseen-faces", value: "false" },
  { name: "texturing-data-term", value: "gmi" },
  { name: "skip-orthophoto", value: "true" },
  { name: "skip-report", value: "true" },
  { name: "auto-boundary", value: "true" },
  { name: "pc-filter", value: "2.5" },
  { name: "gps-accuracy", value: "0.5" },
  { name: "optimize-disk-space", value: "true" },
];

/** Sharper mesh. pc-quality ultra keeps depth maps at the photo size. The crop raises the vertex cap. */
export const HIGH_OPTIONS: { name: string; value: string }[] = [
  { name: "feature-quality", value: "ultra" },
  { name: "pc-quality", value: "ultra" },
  { name: "min-num-features", value: "16000" },
  { name: "matcher-neighbors", value: "12" },
  { name: "mesh-octree-depth", value: "11" },
  { name: "mesh-size", value: "600000" },
  { name: "max-concurrency", value: "6" },
  ...SHARED_OPTIONS,
];

/** Faster. pc-quality high, and matching only the 6 nearest photos. */
export const QUICK_OPTIONS: { name: string; value: string }[] = [
  { name: "feature-quality", value: "high" },
  { name: "pc-quality", value: "high" },
  { name: "min-num-features", value: "12000" },
  { name: "matcher-neighbors", value: "6" },
  { name: "mesh-octree-depth", value: "11" },
  { name: "mesh-size", value: "250000" },
  { name: "max-concurrency", value: "8" },
  ...SHARED_OPTIONS,
];

export const CLOSE_RANGE_OPTIONS = HIGH_OPTIONS;

export type ProcessPreset = "quick" | "high";

/**
 * NodeODM 3.6.2 strips every `"` from option values before it builds the command,
 * so a JSON option is destroyed and a filename is rejected. Do not send cameras or boundary.
 * When the phone sent a dome, turn auto-boundary off and crop the mesh in the gateway.
 */
export function optionsForPreset(preset: ProcessPreset | undefined, hasBounds = false): { name: string; value: string }[] {
  return (preset === "quick" ? QUICK_OPTIONS : HIGH_OPTIONS).map((option) =>
    option.name === "auto-boundary" ? { name: "auto-boundary", value: hasBounds ? "false" : "true" } : option,
  );
}

export function atlasLimitForPreset(preset: ProcessPreset | undefined): number {
  return preset === "quick" ? 4096 : 8192;
}

/** NodeODM reports one percent. These bands match the usual close-range stage order. */
export function stageFromOdmProgress(progress: number): string {
  if (progress < 18) return "Aligning photos";
  if (progress < 42) return "Building point cloud";
  if (progress < 78) return "Meshing";
  if (progress < 96) return "Texturing";
  return "Finishing";
}

export type PoseRecord = {
  name: string;
  fx: number;
  fy: number;
  cx: number;
  cy: number;
  width: number;
  height: number;
  worldFromCamera: number[];
};

/**
 * ARCore is right-handed and Y-up. geo.txt is easting, northing, altitude.
 * easting = x, northing = -z, altitude = y. That map has determinant +1.
 * Writing x, z, y was a reflection and made bundle adjustment fight the prior.
 */
export function geoFromArcore(center: [number, number, number]): [number, number, number] {
  return [center[0], -center[2], center[1]];
}

/** Scalar triple product of the ARCore axes after geoFromArcore. +1 keeps the right hand. */
export function geoHandedness(): number {
  const x = geoFromArcore([1, 0, 0]);
  const y = geoFromArcore([0, 1, 0]);
  const z = geoFromArcore([0, 0, 1]);
  const cross = [
    y[1] * z[2] - y[2] * z[1],
    y[2] * z[0] - y[0] * z[2],
    y[0] * z[1] - y[1] * z[0],
  ];
  return x[0] * cross[0] + x[1] * cross[1] + x[2] * cross[2];
}

/** Local tmerc at lon 0, lat 0. ODM writes shots.geojson back in EPSG:4326 degrees. */
export const GEO_PROJ = "+proj=tmerc +lat_0=0 +lon_0=0 +k=1 +x_0=0 +y_0=0 +ellps=WGS84 +units=m +no_defs";
const EARTH_RADIUS = 6378137;

/** Metres per degree at the geo.txt origin. Longitude is scaled by cos(latitude). */
export function localMetersPerDegree(latitudeDegrees = 0): { longitude: number; latitude: number } {
  return {
    longitude: (Math.PI / 180) * EARTH_RADIUS * Math.cos((latitudeDegrees * Math.PI) / 180),
    latitude: (Math.PI / 180) * EARTH_RADIUS,
  };
}

export function lonLatFromLocalMeters(east: number, north: number, altitude: number): [number, number, number] {
  const scale = localMetersPerDegree();
  return [east / scale.longitude, north / scale.latitude, altitude];
}

/** Inverse of geoFromArcore: mesh easting, northing, altitude back to ARCore. */
export function arcoreFromGeo(center: [number, number, number]): [number, number, number] {
  return [center[0], center[2], -center[1]];
}

/** Our geo.txt projection, and EPSG:4326, both come back as lon/lat in shots.geojson. */
export function shotsAreGeographic(projLine: string): boolean {
  return /EPSG:4326|\+proj=(tmerc|longlat|latlong)/i.test(projLine);
}

/**
 * ODM's odm_georeferencing_model_geo.txt says "WGS84 UTM 31N". That is not the
 * proj string this gateway wrote, and it must not turn the degree conversion off.
 * Only an explicit +proj= or EPSG: header can change the default.
 */
export function geographicShotsFromHeader(header: string | undefined): boolean {
  const line = header?.trim() ?? "";
  if (!/^\+proj=|^EPSG:/i.test(line)) return true;
  return shotsAreGeographic(line);
}

/** Local meter frame from ARCore, not a GPS fix. The phone still aligns the finished mesh. */
export function geoText(poses: PoseRecord[]): string {
  const lines = [GEO_PROJ];
  for (const pose of poses) {
    const center = cameraCenter(pose.worldFromCamera);
    if (!center) continue;
    const [east, north, altitude] = geoFromArcore(center);
    lines.push(`${pose.name} ${east.toFixed(4)} ${north.toFixed(4)} ${altitude.toFixed(4)}`);
  }
  return lines.join("\n") + "\n";
}

export type ObjectBounds = { center: [number, number, number]; radius: number };

export function boundsInGeo(bounds: ObjectBounds): ObjectBounds {
  return { center: geoFromArcore(bounds.center), radius: bounds.radius };
}

export function cameraCenter(matrix: number[]): [number, number, number] | null {
  if (matrix.length !== 16) return null;
  const [x, y, z] = [matrix[12], matrix[13], matrix[14]];
  if (![x, y, z].every((value) => Number.isFinite(value))) return null;
  return [x, y, z];
}

/** OpenSfM angle-axis rotation. Camera center is -R^T * translation. */
export function opensfmCenter(rotation: number[], translation: number[]): [number, number, number] | null {
  if (rotation.length !== 3 || translation.length !== 3) return null;
  const matrix = rodrigues(rotation);
  const x = -(matrix[0][0] * translation[0] + matrix[1][0] * translation[1] + matrix[2][0] * translation[2]);
  const y = -(matrix[0][1] * translation[0] + matrix[1][1] * translation[1] + matrix[2][1] * translation[2]);
  const z = -(matrix[0][2] * translation[0] + matrix[1][2] * translation[1] + matrix[2][2] * translation[2]);
  if (![x, y, z].every((value) => Number.isFinite(value))) return null;
  return [x, y, z];
}

type Shot = { rotation?: number[]; translation?: number[] };

/** OpenSfM writes a list of reconstructions. Older files are a single object. */
export function centersFromReconstruction(json: unknown): { name: string; center: [number, number, number] }[] {
  const models = Array.isArray(json) ? json : json && typeof json === "object" ? [json] : [];
  const centers: { name: string; center: [number, number, number] }[] = [];
  for (const model of models) {
    const shots = (model as { shots?: Record<string, Shot> }).shots;
    if (!shots) continue;
    for (const [name, shot] of Object.entries(shots)) {
      if (!shot?.rotation || !shot.translation) continue;
      const center = opensfmCenter(shot.rotation, shot.translation);
      if (center) centers.push({ name, center });
    }
  }
  return centers;
}

export type GeoOffset = { east: number; north: number; alt: number };

/** odm_georeferencing/coords.txt: a proj line, then the easting/northing subtracted from the OBJ. */
export function meshFrameOffset(text: string): GeoOffset | null {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index--) {
    const parts = lines[index].split(/\s+/).map(Number);
    if (parts.length >= 2 && parts.every((value) => Number.isFinite(value))) {
      return { east: parts[0], north: parts[1], alt: parts[2] ?? 0 };
    }
  }
  return null;
}

type ShotFeature = {
  properties?: { filename?: string };
  geometry?: { type?: string; coordinates?: number[] };
};

export type ShotFrame = { offset?: GeoOffset | null; geographic?: boolean };

/**
 * Camera centres from the GeoJSON point. ODM writes that point in EPSG:4326.
 * geographic converts those degrees with the inverse of geoText, including cos(lat) on longitude.
 * Rotation and translation are ignored: they are a different frame.
 */
export function centersFromShotsGeoJson(json: unknown, frame?: ShotFrame): { name: string; center: [number, number, number] }[] {
  const features = (json as { features?: ShotFeature[] }).features;
  if (!features) return [];
  const raw: { name: string; center: [number, number, number] }[] = [];
  for (const feature of features) {
    const name = feature.properties?.filename;
    const coordinates = feature.geometry?.type === "Point" ? feature.geometry.coordinates : undefined;
    if (!name || !coordinates || coordinates.length < 2) continue;
    const x = Number(coordinates[0]);
    const y = Number(coordinates[1]);
    const z = Number(coordinates[2] ?? 0);
    if (![x, y, z].every((value) => Number.isFinite(value))) continue;
    raw.push({ name, center: [x, y, z] });
  }
  return placeInMeshFrame(raw, frame?.offset ?? null, frame?.geographic === true);
}

function placeInMeshFrame(
  centers: { name: string; center: [number, number, number] }[],
  offset: GeoOffset | null,
  geographic: boolean,
): { name: string; center: [number, number, number] }[] {
  if (!centers.length) return centers;
  const scale = localMetersPerDegree();
  const shifted = centers.map((item) => {
    const [x, y, z] = item.center;
    if (!geographic) return item;
    return { name: item.name, center: [x * scale.longitude, y * scale.latitude, z] as [number, number, number] };
  });
  if (!offset) return shifted;
  let meanX = 0;
  let meanY = 0;
  for (const item of shifted) {
    meanX += item.center[0];
    meanY += item.center[1];
  }
  meanX /= shifted.length;
  meanY /= shifted.length;
  const origin = Math.hypot(offset.east, offset.north);
  const nearOffset = Math.hypot(meanX - offset.east, meanY - offset.north);
  const local = Math.hypot(meanX, meanY);
  if (origin > 100 && nearOffset + 50 < local) {
    return shifted.map((item) => ({
      name: item.name,
      center: [item.center[0] - offset.east, item.center[1] - offset.north, item.center[2] - offset.alt] as [number, number, number],
    }));
  }
  return shifted;
}

export type AlignmentFit = { trusted: boolean; scale: number | null; rms: number | null; reason?: string };

/** 15 cm, or 5% of the ARCore camera span when the walk is larger than that. */
export function alignmentRmsLimit(pairs: { target: [number, number, number] }[]): number {
  let min = [Infinity, Infinity, Infinity];
  let max = [-Infinity, -Infinity, -Infinity];
  for (const pair of pairs) {
    for (let axis = 0; axis < 3; axis++) {
      min[axis] = Math.min(min[axis], pair.target[axis]);
      max[axis] = Math.max(max[axis], pair.target[axis]);
    }
  }
  const span = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  return Math.max(0.15, span * 0.05);
}

/** Reject a camera fit that would shrink the rock away or miss it by more than the RMS limit. */
export function assessAlignment(pairs: { source: [number, number, number]; target: [number, number, number] }[]): AlignmentFit {
  if (pairs.length < 3) return { trusted: false, scale: null, rms: null, reason: "fewer than 3 camera pairs" };
  const fit = umeyama(pairs);
  if (!fit) return { trusted: false, scale: null, rms: null, reason: "the cameras do not fix a scale" };
  if (fit.scale < 0.5 || fit.scale > 2) {
    return { trusted: false, scale: fit.scale, rms: fit.rms, reason: `scale ${fit.scale.toFixed(3)} is outside 0.5 to 2` };
  }
  const limit = alignmentRmsLimit(pairs);
  if (fit.rms > limit) {
    return { trusted: false, scale: fit.scale, rms: fit.rms, reason: `rms ${(fit.rms * 100).toFixed(1)} cm is over ${(limit * 100).toFixed(0)} cm` };
  }
  return { trusted: true, scale: fit.scale, rms: fit.rms };
}

function umeyama(pairs: { source: [number, number, number]; target: [number, number, number] }[]): { scale: number; rms: number } | null {
  const count = pairs.length;
  const sourceMean = [0, 0, 0];
  const targetMean = [0, 0, 0];
  for (const pair of pairs) {
    sourceMean[0] += pair.source[0];
    sourceMean[1] += pair.source[1];
    sourceMean[2] += pair.source[2];
    targetMean[0] += pair.target[0];
    targetMean[1] += pair.target[1];
    targetMean[2] += pair.target[2];
  }
  for (let axis = 0; axis < 3; axis++) {
    sourceMean[axis] /= count;
    targetMean[axis] /= count;
  }
  const covariance = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  let variance = 0;
  for (const pair of pairs) {
    const s = [pair.source[0] - sourceMean[0], pair.source[1] - sourceMean[1], pair.source[2] - sourceMean[2]];
    const t = [pair.target[0] - targetMean[0], pair.target[1] - targetMean[1], pair.target[2] - targetMean[2]];
    variance += s[0] * s[0] + s[1] * s[1] + s[2] * s[2];
    for (let row = 0; row < 3; row++) {
      for (let column = 0; column < 3; column++) covariance[row][column] += t[row] * s[column];
    }
  }
  if (variance < 1e-10) return null;
  const { u, s, v } = svd3(covariance);
  const product = mul(u, transpose(v));
  const det = determinant(product);
  const diagonal = [1, 1, det < 0 ? -1 : 1];
  const rotation = mul(mul(u, diag(diagonal)), transpose(v));
  const scale = (s[0] + s[1] + diagonal[2] * s[2]) / variance;
  if (!Number.isFinite(scale) || scale <= 0) return null;
  const rotatedMean = applyRotation(rotation, sourceMean);
  const translation = [
    targetMean[0] - scale * rotatedMean[0],
    targetMean[1] - scale * rotatedMean[1],
    targetMean[2] - scale * rotatedMean[2],
  ];
  let error = 0;
  for (const pair of pairs) {
    const moved = applyRotation(rotation, pair.source);
    const dx = scale * moved[0] + translation[0] - pair.target[0];
    const dy = scale * moved[1] + translation[1] - pair.target[1];
    const dz = scale * moved[2] + translation[2] - pair.target[2];
    error += dx * dx + dy * dy + dz * dz;
  }
  return { scale, rms: Math.sqrt(error / count) };
}

function applyRotation(rotation: number[][], point: number[]): number[] {
  return [
    rotation[0][0] * point[0] + rotation[0][1] * point[1] + rotation[0][2] * point[2],
    rotation[1][0] * point[0] + rotation[1][1] * point[1] + rotation[1][2] * point[2],
    rotation[2][0] * point[0] + rotation[2][1] * point[1] + rotation[2][2] * point[2],
  ];
}

function transpose(matrix: number[][]): number[][] {
  return matrix[0].map((_, column) => matrix.map((row) => row[column]));
}

function mul(a: number[][], b: number[][]): number[][] {
  return a.map((row) => b[0].map((_, column) => row.reduce((sum, value, index) => sum + value * b[index][column], 0)));
}

function diag(values: number[]): number[][] {
  return values.map((value, row) => values.map((_, column) => (row === column ? value : 0)));
}

function determinant(matrix: number[][]): number {
  const [a, b, c] = matrix;
  return a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
}

function svd3(matrix: number[][]): { u: number[][]; s: number[]; v: number[][] } {
  const ata = mul(transpose(matrix), matrix);
  const eigen = jacobi(ata);
  const values = eigen.values.map((value) => Math.max(0, value));
  const order = [0, 1, 2].sort((a, b) => values[b] - values[a]);
  const v = order.map((index) => eigen.vectors.map((row) => row[index]));
  const vColumns = transpose(v);
  const singular = order.map((index) => Math.sqrt(values[index]));
  const av = mul(matrix, vColumns);
  const u = [0, 1, 2].map((column) => {
    if (singular[column] < 1e-10) return [column === 0 ? 1 : 0, column === 1 ? 1 : 0, column === 2 ? 1 : 0];
    return av.map((row) => row[column] / singular[column]);
  });
  return { u: transpose(u), s: singular, v: vColumns };
}

function jacobi(matrix: number[][]): { values: number[]; vectors: number[][] } {
  const a = matrix.map((row) => row.slice());
  const vectors = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let iteration = 0; iteration < 24; iteration++) {
    let p = 0;
    let q = 1;
    let largest = Math.abs(a[0][1]);
    if (Math.abs(a[0][2]) > largest) {
      p = 0;
      q = 2;
      largest = Math.abs(a[0][2]);
    }
    if (Math.abs(a[1][2]) > largest) {
      p = 1;
      q = 2;
      largest = Math.abs(a[1][2]);
    }
    if (largest < 1e-12) break;
    const app = a[p][p];
    const aqq = a[q][q];
    const apq = a[p][q];
    const tau = (aqq - app) / (2 * apq);
    const tangent = Math.sign(tau || 1) / (Math.abs(tau) + Math.sqrt(1 + tau * tau));
    const cosine = 1 / Math.sqrt(1 + tangent * tangent);
    const sine = tangent * cosine;
    a[p][p] = app - tangent * apq;
    a[q][q] = aqq + tangent * apq;
    a[p][q] = 0;
    a[q][p] = 0;
    for (let k = 0; k < 3; k++) {
      if (k === p || k === q) continue;
      const aik = a[k][p];
      const akq = a[k][q];
      a[k][p] = a[p][k] = cosine * aik - sine * akq;
      a[k][q] = a[q][k] = sine * aik + cosine * akq;
    }
    for (let k = 0; k < 3; k++) {
      const vip = vectors[k][p];
      const viq = vectors[k][q];
      vectors[k][p] = cosine * vip - sine * viq;
      vectors[k][q] = sine * vip + cosine * viq;
    }
  }
  return { values: [a[0][0], a[1][1], a[2][2]], vectors };
}

export function pairCenters(
  centers: { name: string; center: [number, number, number] }[],
  poses: Record<string, { worldFromCamera?: number[] }>,
): { name: string; source: [number, number, number]; target: [number, number, number] }[] {
  const byName = new Map<string, { worldFromCamera?: number[] }>();
  for (const [name, pose] of Object.entries(poses)) byName.set(poseKey(name), pose);
  const pairs = [];
  for (const item of centers) {
    const pose = byName.get(poseKey(item.name));
    const target = pose?.worldFromCamera ? cameraCenter(pose.worldFromCamera) : null;
    if (target) pairs.push({ name: item.name, source: item.center, target });
  }
  return pairs;
}

function poseKey(name: string): string {
  const base = (name.split(/[/\\]/).pop() ?? name).toLowerCase();
  return base.replace(/\.(jpe?g|png|tif|tiff)$/i, "");
}

function rodrigues(rotation: number[]): number[][] {
  const theta = Math.hypot(rotation[0], rotation[1], rotation[2]);
  if (theta < 1e-12) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const x = rotation[0] / theta;
  const y = rotation[1] / theta;
  const z = rotation[2] / theta;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const v = 1 - c;
  return [
    [c + x * x * v, x * y * v - z * s, x * z * v + y * s],
    [y * x * v + z * s, c + y * y * v, y * z * v - x * s],
    [z * x * v - y * s, z * y * v + x * s, c + z * z * v],
  ];
}

export type OdmInfo = { status: number; progress: number; error?: string; processingTime?: number };

export type OdmInfoPayload = {
  status?: { code?: number; errorMessage?: string };
  progress?: number;
  error?: string;
  processingTime?: number;
};

/** NodeODM puts the real failure on status.errorMessage. Older replies used a top-level error. */
export function odmErrorFromPayload(payload: OdmInfoPayload): string | undefined {
  const fromStatus = payload.status?.errorMessage?.trim();
  if (fromStatus) return fromStatus;
  const top = payload.error?.trim();
  return top || undefined;
}

/** Setup never started, the temp dir could not be moved, or NodeODM dropped the connection. */
export function isRetryableOdmFailure(input: { status?: number; error?: string; processingTime?: number; thrown?: unknown }): boolean {
  const thrown = input.thrown instanceof Error ? input.thrown.message : typeof input.thrown === "string" ? input.thrown : "";
  const text = `${thrown} ${input.error ?? ""}`;
  if (/ENOTDIR|ENOENT|Cannot move|not a directory|Callback was already called|ECONNREFUSED|ECONNRESET|EAI_AGAIN|fetch failed|socket hang up|other side closed|NodeODM (?:refused the task|status) \(5\d\d\)/i.test(text)) {
    return true;
  }
  return input.status === 30 && input.processingTime === -1;
}

export type OdmClient = {
  reachable(): Promise<boolean>;
  createTask(files: { name: string; bytes: Buffer }[], options?: { name: string; value: string }[]): Promise<string>;
  taskInfo(uuid: string): Promise<OdmInfo>;
  downloadAll(uuid: string): Promise<Buffer>;
};

export function nodeOdmClient(baseUrl: string): OdmClient {
  const root = baseUrl.replace(/\/$/, "");
  return {
    async reachable() {
      try {
        const response = await fetch(`${root}/info`, { signal: AbortSignal.timeout(2500) });
        return response.ok;
      } catch {
        return false;
      }
    },
    async createTask(files, options = CLOSE_RANGE_OPTIONS) {
      const packed = multipart([
        ...files.map((file) => ({
          name: "images",
          filename: file.name,
          type: file.name.endsWith(".txt") || file.name.endsWith(".json") ? "application/json" : "image/jpeg",
          body: file.bytes,
        })),
        { name: "options", type: "application/json", body: Buffer.from(JSON.stringify(options)) },
      ]);
      const response = await fetch(`${root}/task/new`, { method: "POST", headers: { "content-type": packed.type }, body: new Uint8Array(packed.body) });
      if (!response.ok) throw new Error(`NodeODM refused the task (${response.status})`);
      const payload = await response.json() as { uuid?: string };
      if (!payload.uuid) throw new Error("NodeODM did not return a task id");
      return payload.uuid;
    },
    async taskInfo(uuid) {
      const response = await fetch(`${root}/task/${uuid}/info`, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error(`NodeODM status ${response.status}`);
      const payload = await response.json() as OdmInfoPayload;
      return {
        status: payload.status?.code ?? 0,
        progress: payload.progress ?? 0,
        error: odmErrorFromPayload(payload),
        processingTime: payload.processingTime,
      };
    },
    async downloadAll(uuid) {
      const response = await fetch(`${root}/task/${uuid}/download/all.zip`);
      if (!response.ok) throw new Error(`NodeODM download ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    },
  };
}

function multipart(parts: { name: string; filename?: string; type: string; body: Buffer }[]): { type: string; body: Buffer } {
  const boundary = `mc${Date.now().toString(16)}`;
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const disposition = part.filename
      ? `form-data; name="${part.name}"; filename="${part.filename}"`
      : `form-data; name="${part.name}"`;
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: ${disposition}\r\nContent-Type: ${part.type}\r\n\r\n`));
    chunks.push(part.body);
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { type: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat(chunks) };
}
