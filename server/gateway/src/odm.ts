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
  { name: "mesh-octree-depth", value: "12" },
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

/** NodeODM's cameras and boundary options are domain json: the value is the JSON text, not a filename. */
export function optionsForPreset(
  preset: ProcessPreset | undefined,
  inline?: { cameras?: string; boundary?: string },
): { name: string; value: string }[] {
  const hasBoundary = Boolean(inline?.boundary);
  const base = (preset === "quick" ? QUICK_OPTIONS : HIGH_OPTIONS).map((option) =>
    option.name === "auto-boundary" ? { name: "auto-boundary", value: hasBoundary ? "false" : "true" } : option,
  );
  const extra: { name: string; value: string }[] = [];
  if (inline?.cameras) extra.push({ name: "cameras", value: inline.cameras });
  if (inline?.boundary) extra.push({ name: "boundary", value: inline.boundary });
  return [...base, ...extra];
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

/** Local meter frame from ARCore, not a GPS fix. The phone still aligns the finished mesh. */
export function geoText(poses: PoseRecord[]): string {
  const lines = ["+proj=tmerc +lat_0=0 +lon_0=0 +k=1 +x_0=0 +y_0=0 +ellps=WGS84 +units=m +no_defs"];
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

/** OpenSfM brown model. Focal lengths are divided by the longer image side, which is fx/width when the frame is landscape. */
export function opensfmCamera(pose: PoseRecord): Record<string, number | string> {
  const max = Math.max(pose.width, pose.height) || 1;
  return {
    projection_type: "brown",
    width: pose.width,
    height: pose.height,
    focal_x: pose.fx / max,
    focal_y: pose.fy / max,
    c_x: (pose.cx - pose.width / 2) / max,
    c_y: (pose.cy - pose.height / 2) / max,
    k1: 0,
    k2: 0,
    p1: 0,
    p2: 0,
    k3: 0,
  };
}

export function camerasJson(poses: PoseRecord[]): string {
  const models: Record<string, Record<string, number | string>> = {};
  for (const pose of poses) {
    if (!(pose.width > 0) || !(pose.height > 0) || !(pose.fx > 0) || !(pose.fy > 0)) continue;
    models[`${pose.width}x${pose.height}`] = opensfmCamera(pose);
  }
  const values = Object.values(models);
  if (values.length === 1) models.all = values[0];
  return JSON.stringify(models);
}

/** A ring around the rock in the same local tmerc frame as geo.txt, written as lon/lat for ODM's boundary. */
export function boundaryGeoJson(bounds: ObjectBounds): string {
  const geo = boundsInGeo(bounds);
  const earth = 6378137;
  const ring: [number, number][] = [];
  const steps = 16;
  for (let i = 0; i <= steps; i++) {
    const angle = (i / steps) * Math.PI * 2;
    const east = geo.center[0] + Math.cos(angle) * geo.radius;
    const north = geo.center[1] + Math.sin(angle) * geo.radius;
    ring.push([(east / earth) * (180 / Math.PI), (north / earth) * (180 / Math.PI)]);
  }
  return JSON.stringify({
    type: "Feature",
    properties: { radius: geo.radius },
    geometry: { type: "Polygon", coordinates: [ring] },
  });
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

/** shots.geojson keeps filename plus the same OpenSfM rotation and translation. */
export function centersFromShotsGeoJson(json: unknown): { name: string; center: [number, number, number] }[] {
  const features = (json as { features?: { properties?: { filename?: string; rotation?: number[]; translation?: number[] } }[] }).features;
  if (!features) return [];
  const centers: { name: string; center: [number, number, number] }[] = [];
  for (const feature of features) {
    const name = feature.properties?.filename;
    const rotation = feature.properties?.rotation;
    const translation = feature.properties?.translation;
    if (!name || !rotation || !translation) continue;
    const center = opensfmCenter(rotation, translation);
    if (center) centers.push({ name, center });
  }
  return centers;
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
