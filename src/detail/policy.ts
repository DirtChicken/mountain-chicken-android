export const MIN_DETAIL_PHOTOS = 20;
export const RECOMMENDED_DETAIL_PHOTOS = 80;

export type DetailSaveChoice = "upload" | "warn-upload" | "too-few" | "skip";

/** High detail sends from 20 photos. Fewer than 80 still uploads, with a warning. */
export function detailSaveChoice(detail: boolean, count: number): DetailSaveChoice {
  if (!detail) return "skip";
  if (count >= RECOMMENDED_DETAIL_PHOTOS) return "upload";
  if (count >= MIN_DETAIL_PHOTOS) return "warn-upload";
  return "too-few";
}

export type UploadPhase = "queued" | "uploading" | "submitted" | "processing" | "downloading" | "done" | "failed" | "waiting";

export function formatUploadStatus(job: {
  phase?: string;
  status?: string;
  names?: string[];
  total?: number;
  uploaded?: number;
  progress?: number;
  message?: string;
  taskId?: string | null;
  jobId?: string | null;
} | null): string {
  if (!job) return "not queued";
  const total = job.total ?? job.names?.length ?? 0;
  const uploaded = job.uploaded ?? 0;
  const phase = job.phase ?? inferPhase(job.status, job.message);
  switch (phase) {
    case "queued":
      return `queued · ${total} photos`;
    case "uploading":
      return `uploading ${uploaded}/${total}`;
    case "submitted":
      return `submitted ${job.taskId || job.jobId || ""}`.trim();
    case "processing":
      return `processing ${Math.round(job.progress ?? 0)}%`;
    case "downloading":
      return "downloading";
    case "done":
      return "done";
    case "failed":
      return `failed · ${job.message || "The upload failed"}`;
    case "waiting":
      return `waiting · ${job.message || "The PC has not answered"}`;
    default:
      return job.status || "not queued";
  }
}

function inferPhase(status?: string, message?: string): string {
  if (status === "complete") return "done";
  if (status === "failed") return "failed";
  if (status === "waiting") return "waiting";
  if (status === "running") return "processing";
  if (message?.startsWith("Upload")) return "uploading";
  if (status === "queued" || status === "collecting") return "queued";
  return status ?? "not queued";
}
