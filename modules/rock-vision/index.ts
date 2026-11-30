import { requireNativeModule } from "expo-modules-core";

export type ColorFrame = {
  success: boolean;
  jpegBase64?: string;
  width?: number;
  height?: number;
  fx?: number;
  fy?: number;
  cx?: number;
  cy?: number;
  worldFromCamera?: number[];
  source?: string;
  error?: string;
};

export type NativeFeature = { x: number; y: number; d: string };

export type DepthPoint = { x: number; y: number; z: number };

export type DepthSample = {
  success: boolean;
  skipped?: boolean;
  mode: string;
  source: string;
  message: string;
  error?: string;
  points: DepthPoint[];
};

type NativeModule = {
  captureColor: () => Promise<ColorFrame>;
  captureArColor?: () => Promise<ColorFrame & { bytes?: number }>;
  describe: (jpegBase64: string) => Promise<{ points?: NativeFeature[]; sharpness?: number; error?: string }>;
  sampleDepth: () => Promise<DepthSample>;
  probeGateway?: (url: string, appKey: string) => Promise<{ ok: boolean; status: number; cleartextBlocked: boolean; error: string }>;
  networkPath?: () => Promise<{ vpn: boolean; wifi: boolean; cellular: boolean }>;
};

let native: NativeModule | null | undefined;

function module(): NativeModule | null {
  if (native !== undefined) return native;
  try {
    native = requireNativeModule<NativeModule>("RockVision");
  } catch {
    native = null;
  }
  return native;
}

export function captureColorFrame(): Promise<ColorFrame> {
  const current = module();
  if (!current) return Promise.resolve({ success: false, error: "Rock vision is not in this install" });
  return current.captureColor();
}

export function describeNative(jpegBase64: string) {
  const current = module();
  if (!current) return Promise.resolve({ points: [] as NativeFeature[], sharpness: 0 });
  return current.describe(jpegBase64);
}

export function captureArColor(): Promise<ColorFrame & { bytes?: number }> {
  const current = module();
  if (!current || !("captureArColor" in current)) {
    return Promise.resolve({ success: false, error: "ARCore color capture is not in this install" });
  }
  return (current as NativeModule & { captureArColor: () => Promise<ColorFrame & { bytes?: number }> }).captureArColor();
}

export function probeGatewayNative(url: string, appKey: string) {
  const current = module();
  if (!current?.probeGateway) return null;
  return current.probeGateway(url, appKey);
}

export function networkPathNative() {
  const current = module();
  if (!current?.networkPath) return null;
  return current.networkPath();
}

export function sampleDepth(): Promise<DepthSample> {
  const current = module();
  if (!current?.sampleDepth) {
    return Promise.resolve({
      success: false,
      mode: "unavailable",
      source: "none",
      message: "This install cannot read the depth image.",
      points: [],
    });
  }
  return current.sampleDepth();
}
