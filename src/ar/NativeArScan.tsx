import { useEffect, useRef, useState } from "react";
import { Dimensions, StyleSheet } from "react-native";
import {
  ViroARScene,
  ViroARSceneNavigator,
  ViroARTrackingReasonConstants,
  ViroGeometry,
  ViroMaterials,
  ViroSphere,
  ViroTrackingStateConstants,
  type ViroARHitTestResult,
} from "@reactvision/react-viro";
import { bestHit, hitPosition, sampleKind } from "./hits";
import { scanStage } from "./scanStage";
import { addScanPhoto, DETAIL_PHOTO_CAP, DETAIL_SHOT_GAP_MS, getCaptureSnapshot, isDetailMode, noteCameraOrigin, noteCaptureWarning, noteSample, noteTracking, noteWorldMesh } from "../state/scanCapture";
import { DOME_RADIUS, domeMarkers, type DomeMarker } from "../mesh/orbitCoverage";
import { hasCameraPose } from "../mesh/photo";
import { captureArColor, describeNative } from "rock-vision";
import { captureDisplayColor } from "../vision/frames";
import { pullMeasuredDepth } from "../vision/depth";

ViroMaterials.createMaterials({
  mcSnap: { lightingModel: "Lambert", diffuseColor: "#C4A574", cullMode: "None" },
  mcSnapHold: { lightingModel: "Constant", diffuseColor: "#F6F1E7" },
  mcDomeOn: { lightingModel: "Constant", diffuseColor: "#E4C99A" },
  mcDomeOff: { lightingModel: "Constant", diffuseColor: "#3C473E" },
});

type SceneProps = {
  arSceneNavigator: {
    getWorldMeshStats?: () => Promise<{
      available: boolean;
      vertexCount?: number;
      triangleCount?: number;
      source?: string;
      accumulated?: boolean;
    }>;
    captureVPSQueryFrame?: (maxSide?: number) => Promise<{
      success: boolean;
      image?: string;
      width?: number;
      height?: number;
      fx?: number;
      fy?: number;
      cx?: number;
      cy?: number;
      worldFromCamera?: number[];
      error?: string;
    }>;
  };
};

function ScanScene(props?: SceneProps) {
  const sceneRef = useRef<ViroARScene>(null);
  const navigator = props?.arSceneNavigator;
  const [dome, setDome] = useState<DomeMarker[]>([]);

  useEffect(() => {
    let alive = true;
    const statsTimer = setInterval(() => {
      void navigator?.getWorldMeshStats?.().then((stats) => {
        if (!alive || !stats?.available) return;
        noteWorldMesh(stats);
      }).catch(() => undefined);
    }, 700);

    const gridTimer = setInterval(() => {
      void sampleGrid(sceneRef.current);
    }, 500);
    let lastShot = 0;
    let photoBusy = false;
    const photoTimer = setInterval(() => {
      if (photoBusy) return;
      const gap = isDetailMode() ? DETAIL_SHOT_GAP_MS : 1400;
      if (Date.now() - lastShot < gap) return;
      lastShot = Date.now();
      photoBusy = true;
      void capturePhoto(sceneRef.current, navigator).finally(() => {
        photoBusy = false;
      });
    }, 120);
    const depthTimer = setInterval(() => {
      void pullDepth();
    }, 125);
    const domeTimer = setInterval(() => {
      const snap = getCaptureSnapshot();
      if (!snap.detail || !snap.domeCenter) {
        setDome([]);
        return;
      }
      setDome(domeMarkers(snap.domeCenter, snap.orbit, DOME_RADIUS));
    }, 500);

    return () => {
      alive = false;
      clearInterval(statsTimer);
      clearInterval(gridTimer);
      clearInterval(photoTimer);
      clearInterval(depthTimer);
      clearInterval(domeTimer);
    };
  }, [navigator]);

  return (
    <ViroARScene
      ref={sceneRef}
      anchorDetectionTypes={["PlanesHorizontal", "PlanesVertical"]}
      onTrackingUpdated={(state, reason) => noteTracking(trackingLabel(state), coachingFor(state, reason))}
      onCameraARHitTest={(event) => {
        const [x, y, z] = event.cameraOrientation.position;
        noteCameraOrigin({ x, y, z });
        const hit = bestHit(event.hitTestResults as ViroARHitTestResult[]);
        if (!hit) return;
        noteSample(hitPosition(hit), sampleKind(hit));
      }}
    >
      {scanStage.vertices && scanStage.normals && scanStage.triangles ? (
        <ViroGeometry
          key={`snap-${scanStage.revision}`}
          vertices={scanStage.vertices}
          normals={scanStage.normals}
          triangleIndices={scanStage.triangles}
          materials={["mcSnap"]}
        />
      ) : null}
      {scanStage.holds.map((hold) => (
        <ViroSphere key={hold.id} position={hold.position} radius={0.045} materials={["mcSnapHold"]} />
      ))}
      {dome.map((marker) => (
        <ViroSphere
          key={marker.id}
          position={[marker.x, marker.y, marker.z]}
          radius={marker.filled ? 0.045 : 0.03}
          materials={[marker.filled ? "mcDomeOn" : "mcDomeOff"]}
        />
      ))}
    </ViroARScene>
  );
}

let depthReading = false;

async function sharpEnough(jpegBase64: string): Promise<boolean> {
  try {
    const mark = await describeNative(jpegBase64);
    if (!mark.sharpness) return true;
    if (mark.sharpness < 6) {
      noteCaptureWarning("That frame was too blurry or too dark. Keep the rock bright and keep walking.");
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

async function pullDepth(): Promise<void> {
  if (depthReading || getCaptureSnapshot().paused) return;
  depthReading = true;
  try {
    const points = await pullMeasuredDepth();
    for (const point of points) noteSample(point, "depth");
  } catch {
    // A missed depth frame does not stop the scan.
  } finally {
    depthReading = false;
  }
}

async function capturePhoto(
  scene: ViroARScene | null,
  navigator: SceneProps["arSceneNavigator"] | undefined,
): Promise<void> {
  if (getCaptureSnapshot().tracking !== "locked") return;
  if (isDetailMode() && getCaptureSnapshot().photoCount >= DETAIL_PHOTO_CAP) return;
  try {
    const [arColor, color, frame] = await Promise.all([
      captureArColor().catch(() => ({ success: false as const })),
      captureDisplayColor(),
      navigator?.captureVPSQueryFrame?.(960).catch(() => undefined),
    ]);
    if (isDetailMode()) {
      if (
        arColor.success &&
        arColor.jpegBase64 &&
        arColor.width &&
        arColor.height &&
        arColor.width >= arColor.height &&
        arColor.fx &&
        arColor.fy &&
        hasCameraPose(arColor.worldFromCamera)
      ) {
        if (!(await sharpEnough(arColor.jpegBase64))) return;
        addScanPhoto({
          width: arColor.width,
          height: arColor.height,
          fx: arColor.fx,
          fy: arColor.fy,
          cx: arColor.cx ?? arColor.width / 2,
          cy: arColor.cy ?? arColor.height / 2,
          worldFromCamera: arColor.worldFromCamera,
          jpegBase64: arColor.jpegBase64,
        });
      }
      return;
    }
    if (arColor.success && arColor.jpegBase64 && arColor.width && arColor.height && arColor.fx && arColor.fy && arColor.worldFromCamera) {
      addScanPhoto({
        width: arColor.width,
        height: arColor.height,
        fx: arColor.fx,
        fy: arColor.fy,
        cx: arColor.cx ?? arColor.width / 2,
        cy: arColor.cy ?? arColor.height / 2,
        worldFromCamera: arColor.worldFromCamera,
        jpegBase64: arColor.jpegBase64,
      });
      return;
    }
    let position;
    let forward;
    let up;
    const pose = await scene?.getCameraOrientationAsync();
    if (pose) {
      position = { x: pose.position[0], y: pose.position[1], z: pose.position[2] };
      forward = { x: pose.forward[0], y: pose.forward[1], z: pose.forward[2] };
      up = { x: pose.up[0], y: pose.up[1], z: pose.up[2] };
    }
    if (color.success && color.jpegBase64 && color.width && color.height && color.fx && color.fy && color.worldFromCamera) {
      if (isDetailMode() && !(await sharpEnough(color.jpegBase64))) return;
      addScanPhoto({
        width: color.width,
        height: color.height,
        fx: color.fx,
        fy: color.fy,
        cx: color.cx ?? color.width / 2,
        cy: color.cy ?? color.height / 2,
        worldFromCamera: color.worldFromCamera,
        position,
        forward,
        up,
        jpegBase64: color.jpegBase64,
      });
      return;
    }
    if (color.success && color.jpegBase64 && color.width && color.height) {
      if (isDetailMode() && !(await sharpEnough(color.jpegBase64))) return;
      const hfov = frame?.success && frame.fx && frame.width ? 2 * Math.atan(frame.width / 2 / frame.fx) : 1.05;
      const fx = (color.width / 2) / Math.tan(hfov / 2);
      addScanPhoto({
        width: color.width,
        height: color.height,
        fx,
        fy: fx,
        cx: color.width / 2,
        cy: color.height / 2,
        position,
        forward,
        up,
        jpegBase64: color.jpegBase64,
      });
      return;
    }
    if (!frame?.success || !frame.image || !frame.width || !frame.height || !frame.fx || !frame.fy) return;
    if (isDetailMode() && !(await sharpEnough(frame.image))) return;
    addScanPhoto({
      width: frame.width,
      height: frame.height,
      fx: frame.fx,
      fy: frame.fy,
      cx: frame.cx ?? frame.width / 2,
      cy: frame.cy ?? frame.height / 2,
      worldFromCamera: frame.worldFromCamera,
      position,
      forward,
      up,
      jpegBase64: frame.image,
    });
  } catch {
    // A missed photo does not stop the scan.
  }
}

async function sampleGrid(scene: ViroARScene | null): Promise<void> {
  if (!scene) return;
  const { width, height } = Dimensions.get("window");
  const xs = [0.22, 0.5, 0.78];
  const ys = [0.28, 0.5, 0.72];
  for (const y of ys) {
    for (const x of xs) {
      try {
        const hits = (await scene.performARHitTestWithPoint(width * x, height * y)) as ViroARHitTestResult[];
        const hit = bestHit(hits);
        if (hit) noteSample(hitPosition(hit), sampleKind(hit));
      } catch {
        return;
      }
    }
  }
}

function trackingLabel(state: number): string {
  if (state === ViroTrackingStateConstants.TRACKING_NORMAL) return "locked";
  if (state === ViroTrackingStateConstants.TRACKING_LIMITED) return "limited";
  return "searching";
}

function coachingFor(state: number, reason: number): string {
  if (state === ViroTrackingStateConstants.TRACKING_NORMAL) {
    return "Keep making passes. Closer, from below, and across the top all fuse into this same scan.";
  }
  if (reason === ViroARTrackingReasonConstants.TRACKING_REASON_EXCESSIVE_MOTION) {
    return "Slow down. Sidestep, don't swing the phone.";
  }
  if (reason === ViroARTrackingReasonConstants.TRACKING_REASON_INSUFFICIENT_FEATURES) {
    return "The face looks blank. Angle across grain, chalk, and cracks.";
  }
  if (reason === ViroARTrackingReasonConstants.TRACKING_REASON_INSUFFICIENT_LIGHT) {
    return "Too dark to lock the rock. Find some light on the face.";
  }
  return "Point at the rock and move until tracking locks.";
}

export function NativeArScan() {
  return (
    <ViroARSceneNavigator
      initialScene={{ scene: ScanScene }}
      style={styles.fill}
      worldMeshEnabled
      depthEnabled
      depthCaptureEnabled
      occlusionMode="depthBased"
      provider="none"
      worldMeshConfig={{
        accumulate: true,
        voxelSize: 0.025,
        maxMemoryMB: 96,
        maxDepth: 6,
        stride: 1,
        minConfidence: 0.2,
        debugDrawEnabled: false,
      }}
    />
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
});
