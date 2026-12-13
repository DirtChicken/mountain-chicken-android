import Constants from "expo-constants";
import { fromBase64 } from "../codec/base64";
import { notifyReady } from "../device/readyNotice";
import { hasCameraPose, type ScanPhoto } from "../mesh/photo";
import { formatUploadStatus, MIN_DETAIL_PHOTOS, type UploadPhase } from "./policy";
import { probeGateway, normalizeGatewayUrl } from "./reach";
import { similarityFromPairs, transformGlb, type AlignmentPair } from "./similarity";
import { readDetailSettings } from "./settings";

const CHUNK = 256 * 1024;
const running = new Set<string>();
let liveLine = "";
const liveListeners = new Set<() => void>();

export function subscribeUploadLine(listener: () => void): () => void {
  liveListeners.add(listener);
  return () => liveListeners.delete(listener);
}

export function readUploadLine(): string {
  return liveLine;
}

export function clearUploadLine(): void {
  if (!liveLine) return;
  liveLine = "";
  liveListeners.forEach((listener) => listener());
}

export type DetailReport = {
  options: string;
  seconds: number;
  glbBytes: number;
  triangles: number;
  vertices: number;
  texture: string;
  parts: number;
};

export type DetailJobFile = {
  meshUrl: string;
  jobId: string | null;
  names: string[];
  status: string;
  progress: number;
  message: string;
  phase?: UploadPhase;
  uploaded?: number;
  total?: number;
  taskId?: string | null;
  stage?: string;
  preset?: "quick" | "high";
  bounds?: { center: [number, number, number]; radius: number } | null;
  gateway?: string;
  /** Set by Retry upload so a failed NodeODM task is handed off again. */
  restart?: boolean;
  report?: DetailReport;
};

type RemoteJob = {
  status: string;
  progress: number;
  message: string;
  taskId?: string | null;
  stage?: string;
  report?: {
    options?: { name: string; value: string }[];
    seconds?: number;
    glbBytes?: number;
    triangles?: number;
    vertices?: number;
    textureWidth?: number;
    textureHeight?: number;
    textureBytes?: number;
    parts?: number;
  };
};

export async function saveDetailPhotos(
  meshUrl: string,
  photos: ScanPhoto[],
  bounds?: { center: [number, number, number]; radius: number } | null,
): Promise<void> {
  const { Directory, File } = await import("expo-file-system");
  const folder = new File(meshUrl).parentDirectory;
  const dir = new Directory(folder, "detail");
  dir.create({ intermediates: true, idempotent: true });
  const kept = photos.filter((photo) => hasCameraPose(photo.worldFromCamera) && photo.height <= photo.width).slice(0, 300);
  const names: string[] = [];
  for (let index = 0; index < kept.length; index++) {
    const name = `photo-${String(index + 1).padStart(4, "0")}.jpg`;
    names.push(name);
    const file = new File(dir, name);
    if (!file.exists) file.create();
    if (kept[index].jpegBase64) {
      await file.write(fromBase64(kept[index].jpegBase64));
    } else {
      const { Paths } = await import("expo-file-system");
      const cached = new File(new Directory(Paths.cache, "detail-capture"), name);
      if (cached.exists) await file.write(await cached.bytes());
    }
  }
  const poses = kept.map((photo, index) => ({
    name: names[index],
    fx: photo.fx,
    fy: photo.fy,
    cx: photo.cx,
    cy: photo.cy,
    width: photo.width,
    height: photo.height,
    worldFromCamera: photo.worldFromCamera,
  }));
  const poseFile = new File(dir, "poses.json");
  if (!poseFile.exists) poseFile.create();
  await poseFile.write(JSON.stringify(poses));
  await publish(meshUrl, {
    meshUrl,
    jobId: null,
    names,
    status: "queued",
    phase: "queued",
    uploaded: 0,
    total: names.length,
    progress: 0,
    gateway: "",
    bounds: bounds ?? null,
    message: `${names.length} posed photos are saved on the phone. Tap Process on PC.`,
  });
}

export async function readDetailJob(meshUrl: string): Promise<DetailJobFile | null> {
  try {
    const { File } = await import("expo-file-system");
    const file = new File(new File(meshUrl).parentDirectory, "detail", "job.json");
    if (!file.exists) return null;
    return JSON.parse(await file.text()) as DetailJobFile;
  } catch {
    return null;
  }
}

export function runDetailJob(meshUrl: string): void {
  if (running.has(meshUrl)) return;
  running.add(meshUrl);
  void work(meshUrl).finally(() => running.delete(meshUrl));
}

async function work(meshUrl: string): Promise<void> {
  const settings = await readDetailSettings();
  const job = await readDetailJob(meshUrl);
  if (!job) return;
  if (!settings.appKey) {
    await publish(meshUrl, {
      phase: "waiting",
      status: "waiting",
      gateway: "Add the PC app key in Settings, then open this rock again.",
      message: "Add the PC app key in Settings, then open this rock again.",
    });
    return;
  }
  const base = normalizeGatewayUrl(settings.url);
  const probe = await probeGateway(base, settings.appKey);
  if (!probe.ok) {
    await publish(meshUrl, {
      phase: "waiting",
      status: "waiting",
      gateway: probe.error,
      message: `${probe.error} Photos stay on the phone. Upload retries when the PC answers.`,
    });
    return;
  }
  const appVersion = Constants.expoConfig?.version ?? "2.3.1";
  const headers = { authorization: `Bearer ${settings.appKey}`, "x-mc-version": appVersion };
  try {
    let jobId = job.jobId;
    let remote: RemoteJob | null = null;
    if (jobId) {
      try {
        remote = await request(`${base}/v1/jobs/${jobId}`, { headers }) as RemoteJob;
      } catch {
        remote = null;
      }
    }
    const alreadyGoing = remote != null && (remote.status === "running" || remote.status === "queued" || remote.status === "complete");
    if (!jobId) {
      const created = await request(`${base}/v1/jobs`, { method: "POST", headers });
      jobId = (created as { id: string }).id;
      await publish(meshUrl, {
        jobId,
        phase: "uploading",
        status: "queued",
        uploaded: 0,
        total: job.names.length,
        gateway: "Job created.",
        message: "Uploading photos.",
      });
    }
    if (!alreadyGoing) {
      const { File } = await import("expo-file-system");
      const dir = new File(new File(meshUrl).parentDirectory, "detail");
      const poses = JSON.parse(await new File(dir, "poses.json").text()) as { name: string; worldFromCamera?: number[] }[];
      const usable = job.names.filter((name) => hasCameraPose(poses.find((item) => item.name === name)?.worldFromCamera));
      let done = 0;
      for (const name of usable) {
        const pose = poses.find((item) => item.name === name);
        try {
          const bytes = new Uint8Array(await new File(dir, name).bytes());
          await uploadPhoto(base, headers, jobId, name, bytes);
          await request(`${base}/v1/jobs/${jobId}/photos/${encodeURIComponent(name)}/pose`, {
            method: "PUT",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(pose),
          });
        } catch (error) {
          const text = error instanceof Error ? error.message : "Pose was rejected";
          await publish(meshUrl, {
            jobId,
            message: `Skipped ${name}: ${text}`,
            gateway: `Skipped ${name}. The rest of the scan still uploads.`,
          });
          continue;
        }
        done += 1;
        await publish(meshUrl, {
          jobId,
          phase: "uploading",
          status: "queued",
          uploaded: done,
          total: usable.length,
          progress: Math.round((done / Math.max(1, usable.length)) * 40),
          gateway: `Uploaded ${done} of ${usable.length}.`,
          message: `Uploading ${done} of ${usable.length} photos.`,
        });
      }
    }
    if (!remote || remote.status === "collecting") {
      remote = await request(`${base}/v1/jobs/${jobId}`, { headers }) as RemoteJob;
    }
    const restartFailed = remote.status === "failed" && job.restart;
    const shouldStart = !alreadyGoing && (!remote.status || remote.status === "collecting" || restartFailed);
    if (shouldStart) {
      const preset = job.preset === "quick" ? "quick" : "high";
      const started = await request(`${base}/v1/jobs/${jobId}/start?preset=${preset}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ preset, appVersion, bounds: job.bounds ?? null }),
      }) as RemoteJob;
      await publish(meshUrl, {
        jobId,
        taskId: started?.taskId ?? null,
        restart: false,
        phase: "submitted",
        status: "queued",
        progress: 40,
        gateway: started?.message || "Submitted.",
        message: `Submitted ${started?.taskId || jobId}.`,
      });
    }
    let status = shouldStart ? "running" : (remote.status || "running");
    let message = remote.message || "The PC is building the textured rock.";
    let progress = remote.progress ?? 40;
    let taskId: string | null = remote.taskId ?? null;
    let report: DetailReport | undefined = slimReport(remote.report);
    while (status !== "complete" && status !== "failed") {
      await new Promise((resolve) => setTimeout(resolve, 4000));
      const body = await request(`${base}/v1/jobs/${jobId}`, { headers }) as RemoteJob;
      status = body.status;
      progress = 40 + Math.round((body.progress ?? 0) * 0.5);
      message = body.message || message;
      taskId = body.taskId ?? taskId;
      report = slimReport(body.report) ?? report;
      const stage = body.stage || (status === "running" ? "Aligning photos" : undefined);
      await publish(meshUrl, {
        jobId,
        taskId,
        stage,
        phase: status === "failed" ? "failed" : "processing",
        status,
        progress,
        gateway: body.message || message,
        message,
        report,
      });
    }
    if (status !== "complete") {
      if (status === "failed") {
        await publish(meshUrl, {
          jobId,
          taskId,
          phase: "failed",
          status: "failed",
          restart: false,
          gateway: message,
          message,
          report,
        });
      }
      return;
    }
    await publish(meshUrl, { jobId, taskId, phase: "downloading", status: "running", progress: 95, message: "Downloading the textured model." });
    const model = await fetch(`${base}/v1/jobs/${jobId}/model.glb`, { headers });
    if (!model.ok) throw new Error("The detailed model did not download");
    const alignment = await request(`${base}/v1/jobs/${jobId}/alignment.json`, { headers }) as { pairs?: AlignmentPair[] };
    const similarity = similarityFromPairs(alignment.pairs ?? []);
    const downloaded = new Uint8Array(await model.arrayBuffer());
    const linedUp = Boolean(similarity && similarity.scale >= 0.2 && similarity.scale <= 5);
    const glb = linedUp && similarity ? transformGlb(downloaded, similarity) : downloaded;
    const { File } = await import("expo-file-system");
    const detail = new File(new File(meshUrl).parentDirectory, "mesh-detail.glb");
    if (!detail.exists) detail.create();
    await detail.write(glb);
    const savedReport = report ? { ...report, glbBytes: glb.length } : report;
    await publish(meshUrl, {
      jobId,
      taskId,
      phase: "done",
      status: "complete",
      progress: 100,
      report: savedReport,
      gateway: linedUp ? "Model downloaded and lined up." : "Model downloaded in the photogrammetry frame.",
      message: linedUp && similarity
        ? `High detail model is lined up with this scan (scale ${similarity.scale.toFixed(2)}). Turn it all the way around. The rough mesh is still here if this one will not open.`
        : "High detail model is on the phone in the photogrammetry frame. It could not be lined up with this scan, so plotted holds stay on the rough model.",
    });
  } catch (error) {
    const text = error instanceof Error ? error.message : "The PC could not be reached";
    if (/at least two/i.test(text)) {
      await publish(meshUrl, {
        phase: "failed",
        status: "failed",
        gateway: text,
        message: text,
      });
      return;
    }
    await publish(meshUrl, {
      phase: "waiting",
      status: "waiting",
      gateway: text,
      message: `${text}. Photos stay on the phone. Upload retries when the gateway answers.`,
    });
  }
}

async function uploadPhoto(base: string, headers: Record<string, string>, jobId: string, name: string, bytes: Uint8Array): Promise<void> {
  const current = await request(`${base}/v1/jobs/${jobId}/photos/${encodeURIComponent(name)}`, { headers }) as {
    received?: number;
    total?: number;
    complete?: boolean;
  };
  let received = current.complete ? bytes.length : current.received ?? 0;
  if (current.total && current.total !== bytes.length) received = 0;
  while (received < bytes.length) {
    const end = Math.min(bytes.length, received + CHUNK) - 1;
    const slice = bytes.slice(received, end + 1);
    const response = await fetch(`${base}/v1/jobs/${jobId}/photos/${encodeURIComponent(name)}`, {
      method: "PUT",
      headers: { ...headers, "content-range": `bytes ${received}-${end}/${bytes.length}` },
      body: slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) as ArrayBuffer,
    });
    if (!response.ok) throw new Error(await errorText(response));
    const body = await response.json() as { received: number };
    received = body.received;
  }
}

export async function resumeQueuedUploads(meshUrls: string[]): Promise<void> {
  for (const meshUrl of meshUrls) {
    const job = await readDetailJob(meshUrl);
    if (job && job.status !== "complete" && !(job.phase === "queued" && !job.jobId)) runDetailJob(meshUrl);
  }
}

export async function startProcessing(meshUrl: string, preset: "quick" | "high"): Promise<string> {
  await publish(meshUrl, { preset, phase: "queued", status: "queued", message: preset === "quick" ? "Quick processing will start." : "High processing will start." });
  runDetailJob(meshUrl);
  return "Upload started.";
}

export async function retryDetailUpload(meshUrl: string): Promise<string> {
  const existing = await readDetailJob(meshUrl);
  if (existing?.status === "complete") return "This scan is already done.";
  if (!existing) {
    const photos = await detailPhotoNames(meshUrl);
    if (photos.length < MIN_DETAIL_PHOTOS) {
      const line = photos.length === 0
        ? "Not queued. The source photos were not saved with this face. Finish turned High detail off below 80 photos, so the gateway was never called. Scan it again with High detail on."
        : `Not queued. Only ${photos.length} source photos are on disk, and ${MIN_DETAIL_PHOTOS} are required.`;
      liveLine = line;
      liveListeners.forEach((listener) => listener());
      return line;
    }
    await publish(meshUrl, {
      jobId: null,
      names: photos,
      status: "queued",
      phase: "queued",
      uploaded: 0,
      total: photos.length,
      progress: 0,
      gateway: "",
      message: `${photos.length} photos were already on the phone. Upload starts now.`,
    });
  } else if (existing.status === "failed") {
    await publish(meshUrl, { status: "waiting", phase: "waiting", restart: true, message: "Trying the NodeODM handoff again." });
  }
  runDetailJob(meshUrl);
  return "Upload started.";
}

async function detailPhotoNames(meshUrl: string): Promise<string[]> {
  try {
    const { Directory, File } = await import("expo-file-system");
    const dir = new Directory(new File(meshUrl).parentDirectory, "detail");
    if (!dir.exists) return [];
    return dir.list()
      .map((item) => item.name)
      .filter((name) => name.endsWith(".jpg"))
      .sort();
  } catch {
    return [];
  }
}

async function publish(meshUrl: string, patch: Partial<DetailJobFile>): Promise<DetailJobFile> {
  const current = await readDetailJob(meshUrl);
  const next: DetailJobFile = {
    meshUrl,
    jobId: null,
    names: [],
    status: "queued",
    progress: 0,
    message: "",
    ...current,
    ...patch,
  };
  await writeJob(meshUrl, next);
  if (next.phase === "done" && current?.phase !== "done") notifyReady("High detail model ready", next.message);
  if (next.phase === "failed" && current?.phase !== "failed") notifyReady("High detail failed", next.message);
  return next;
}

async function request(url: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(await errorText(response));
  const type = response.headers.get("content-type") ?? "";
  return type.includes("json") ? response.json() : null;
}

async function errorText(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: string };
    return body.error || `The PC answered ${response.status}`;
  } catch {
    return `The PC answered ${response.status}`;
  }
}

function slimReport(report: RemoteJob["report"]): DetailReport | undefined {
  if (!report || report.glbBytes == null || report.triangles == null) return undefined;
  const options = (report.options ?? []).map((option) => `${option.name}=${option.value}`).join(", ");
  const texture = report.textureWidth
    ? `${report.textureWidth}×${report.textureHeight} · ${report.textureBytes ?? 0} bytes`
    : "none";
  return {
    options,
    seconds: report.seconds ?? 0,
    glbBytes: report.glbBytes,
    triangles: report.triangles,
    vertices: report.vertices ?? 0,
    texture,
    parts: report.parts ?? 0,
  };
}

async function writeJob(meshUrl: string, job: DetailJobFile): Promise<void> {
  const { Directory, File } = await import("expo-file-system");
  const folder = new File(meshUrl).parentDirectory;
  const dir = new Directory(folder, "detail");
  dir.create({ intermediates: true, idempotent: true });
  const file = new File(dir, "job.json");
  if (!file.exists) file.create();
  await file.write(JSON.stringify(job));
  liveLine = formatUploadStatus(job);
  liveListeners.forEach((listener) => listener());
}
