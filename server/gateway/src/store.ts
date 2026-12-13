import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { PoseRecord } from "./odm.js";

export type PhotoState = {
  total: number;
  received: number;
  complete: boolean;
};

export type JobReport = {
  options: { name: string; value: string }[];
  startedAt: string;
  finishedAt?: string;
  seconds?: number;
  glbBytes?: number;
  triangles?: number;
  vertices?: number;
  textureWidth?: number;
  textureHeight?: number;
  textureBytes?: number;
  parts?: number;
  alignment?: { trusted: boolean; scale: number | null; rms: number | null; reason?: string };
};

export type JobState = {
  id: string;
  createdAt: string;
  status: "collecting" | "queued" | "running" | "failed" | "complete";
  progress: number;
  message: string;
  taskId: string | null;
  preset?: "quick" | "high";
  stage?: string;
  appVersion?: string;
  bounds?: { center: [number, number, number]; radius: number };
  photos: Record<string, PhotoState>;
  poses: Record<string, PoseRecord>;
  report?: JobReport;
};

export class JobStore {
  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true });
  }

  create(): JobState {
    const job: JobState = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      status: "collecting",
      progress: 0,
      message: "Waiting for photos.",
      taskId: null,
      photos: {},
      poses: {},
    };
    this.write(job);
    return job;
  }

  read(id: string): JobState | null {
    if (!safeId(id)) return null;
    const path = join(this.root, id, "job.json");
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as JobState;
  }

  /** Full id, or a unique prefix such as the first 8 characters. */
  find(idOrPrefix: string): JobState | null {
    const exact = safeId(idOrPrefix) ? this.read(idOrPrefix) : null;
    if (exact) return exact;
    if (!/^[0-9a-f-]{4,36}$/i.test(idOrPrefix)) return null;
    const matches = readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.toLowerCase().startsWith(idOrPrefix.toLowerCase()))
      .map((entry) => entry.name);
    if (matches.length !== 1) return null;
    return this.read(matches[0]);
  }

  write(job: JobState): void {
    const dir = join(this.root, job.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "job.json"), JSON.stringify(job));
  }

  photoPath(id: string, name: string): string {
    return join(this.root, id, "photos", safeName(name));
  }

  modelPath(id: string): string {
    return join(this.root, id, "model.glb");
  }

  alignmentPath(id: string): string {
    return join(this.root, id, "alignment.json");
  }

  archivePath(id: string): string {
    return join(this.root, id, "odm-all.zip");
  }
}

export function safeName(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? "";
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(base) || base.startsWith(".")) {
    throw new Error("Photo name is not allowed");
  }
  return base;
}

function safeId(id: string): boolean {
  return /^[0-9a-f-]{36}$/i.test(id);
}

export function applyChunk(existing: Buffer, start: number, chunk: Buffer, total: number): { bytes: Buffer; received: number } {
  if (start !== existing.length) throw new Error(`Resume from byte ${existing.length}, not ${start}`);
  if (start + chunk.length > total) throw new Error("Chunk runs past the end of the photo");
  return { bytes: Buffer.concat([existing, chunk]), received: start + chunk.length };
}
