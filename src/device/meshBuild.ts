export type MeshBuild = {
  source: string;
  points: number;
  spacingMeters: number;
  message: string;
};

const listeners = new Set<() => void>();
let current: MeshBuild | null = null;

export function noteMeshBuild(next: MeshBuild): void {
  current = next;
  listeners.forEach((listener) => listener());
}

export function readMeshBuild(): MeshBuild | null {
  return current;
}

export function subscribeMeshBuild(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function depthSourceLabel(source: string, imageHz: number, depthPoints: number, featurePoints: number): string {
  if (imageHz > 0 || source.startsWith("arcore")) return `depth image (${source})`;
  if (source === "hit-test" || source === "monocular") return "hit-test";
  if (depthPoints > 0) return source && source !== "none" ? source : "depth";
  if (featurePoints > 0) return "camera features";
  return "planes";
}
