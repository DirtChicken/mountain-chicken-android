import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Alert, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ArScanView } from "../ar/ArScanView";
import { isArAvailable } from "../ar/availability";
import { practiceBoulder } from "../mesh/practiceBoulder";
import { reconstructSurface } from "../mesh/reconstruct";
import { chooseMeshPoints } from "../mesh/samples";
import { DETAIL_PHOTO_CAP, getCaptureSnapshot, getScanOrigin, getScanPhotos, groupedSamples, isDetailMode, resetCapture, setCapturePaused, setDetailMode, type CaptureSnapshot } from "../state/scanCapture";
import { noteScreen } from "../device/diagnostics";
import { extendMeshScan, saveMeshScan } from "../state/saveMesh";
import { cameraMatrix } from "../mesh/photo";
import { recognizeFrame, type FingerprintMap, type Recognition } from "../reloc/map";
import { nudgeYaw } from "../reloc/pose";
import { clearPlacedMesh, showPlacedMesh } from "../ar/scanStage";
import { loadDisplayMesh, readFingerprints } from "../storage/meshFiles";
import { describeJpeg } from "../vision/frames";
import { useLibrary } from "../state/useLibrary";
import type { Mat4 } from "../viewer/math";
import type { SurfaceMesh } from "../mesh/types";
import type { Route } from "../domain/types";
import { readDepthReport, subscribeDepthReport } from "../device/depthReport";
import { depthSourceLabel, noteMeshBuild } from "../device/meshBuild";
import { medianSpacing } from "../mesh/faceGrid";
import { spillFusionCheckpoint } from "../storage/fusionCheckpoint";
import { clearUploadLine, saveDetailPhotos } from "../detail/job";
import { DOME_RADIUS } from "../mesh/orbitCoverage";
import { detailSaveChoice, MIN_DETAIL_PHOTOS, RECOMMENDED_DETAIL_PHOTOS } from "../detail/policy";
import type { CoverageCell } from "../mesh/coverage";
import { colors, space } from "../theme/theme";

export default function ScanScreen() {
  noteScreen("scan");
  const params = useLocalSearchParams<{ refine?: string }>();
  const refineParam = Array.isArray(params.refine) ? params.refine[0] : params.refine;
  const ar = isArAvailable();
  const depth = useSyncExternalStore(subscribeDepthReport, readDepthReport, readDepthReport);
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const [tipsOpen, setTipsOpen] = useState(false);
  const [flash, setFlash] = useState(false);
  const seenShutter = useRef(0);
  const [capture, setCapture] = useState<CaptureSnapshot>(getCaptureSnapshot);
  const refineScan = useLibrary((state) => state.scans.find((item) => item.id === refineParam));
  const [customName, setCustomName] = useState<string | null>(null);
  const name = customName ?? refineScan?.name ?? "East face";
  const [saving, setSaving] = useState(false);
  const [savePhase, setSavePhase] = useState<string | null>(null);
  const [showName, setShowName] = useState(false);
  const [match, setMatch] = useState<Recognition | null>(null);
  const [extendId, setExtendId] = useState<string | null>(refineParam ?? null);
  const maps = useRef<FingerprintMap[]>([]);
  const placedMesh = useRef<{ id: string; mesh: SurfaceMesh; routes: Route[] } | null>(null);
  const twist = useRef(0);
  const basePose = useRef<Mat4 | null>(null);

  useEffect(() => {
    clearUploadLine();
    resetCapture();
    clearPlacedMesh();
    const timer = setInterval(() => {
      const snap = getCaptureSnapshot();
      setCapture(snap);
      if (snap.shutter && snap.shutter !== seenShutter.current) {
        seenShutter.current = snap.shutter;
        setFlash(true);
        setTimeout(() => setFlash(false), 110);
      }
    }, 300);
    const scans = useLibrary.getState().scans;
    void Promise.all(scans.map(async (item) => {
      if (!item.meshUrl) return null;
      const json = await readFingerprints(item.meshUrl);
      if (!json) return null;
      const parsed = JSON.parse(json) as FingerprintMap;
      parsed.name = item.name;
      parsed.scanId = item.id;
      return parsed.frames?.length ? parsed : null;
    })).then((loaded) => {
      maps.current = loaded.filter((item): item is FingerprintMap => Boolean(item));
    }).catch(() => undefined);
    const spill = setInterval(() => { void spillFusionCheckpoint(); }, 8000);
    return () => {
      clearInterval(timer);
      clearInterval(spill);
    };
  }, [refineParam]);

  const placeMatch = async (found: Recognition, extraYaw = 0) => {
    const scan = useLibrary.getState().scans.find((item) => item.id === found.scanId);
    if (!scan?.meshUrl) return;
    if (!placedMesh.current || placedMesh.current.id !== scan.id) {
      const mesh = await loadDisplayMesh(scan.meshUrl);
      const routes = useLibrary.getState().routes.filter((route) => route.rockScanId === scan.id);
      placedMesh.current = { id: scan.id, mesh, routes };
    }
    const matrix = nudgeYaw(basePose.current ?? found.sessionFromScan, extraYaw);
    showPlacedMesh(placedMesh.current.mesh, placedMesh.current.routes, matrix);
    setMatch({ ...found, sessionFromScan: matrix });
  };

  const look = async () => {
    const photos = getScanPhotos();
    const photo = photos[photos.length - 1];
    const pose = photo ? cameraMatrix(photo) : null;
    if (!photo || !pose || maps.current.length === 0) return;
    const features = await describeJpeg(photo.jpegBase64);
    const found = recognizeFrame(features, { fx: photo.fx, fy: photo.fy, cx: photo.cx, cy: photo.cy }, pose, maps.current);
    if (!found) return;
    twist.current = 0;
    basePose.current = found.sessionFromScan;
    await placeMatch(found, 0);
  };

  const lookRef = useRef(look);
  useEffect(() => {
    lookRef.current = look;
  });
  useEffect(() => {
    if (!ar) return;
    const timer = setInterval(() => { void lookRef.current(); }, 2800);
    return () => clearInterval(timer);
  }, [ar]);

  const saveReal = async () => {
    const choice = chooseMeshPoints(groupedSamples());
    if (!choice.points.length) {
      Alert.alert("Keep making passes", choice.warning ?? "The rock has not locked in yet.");
      return;
    }
    if (extendId && !match) {
      Alert.alert(
        "Not lined up yet",
        "Keep this face in frame until it is recognized, then finish. Those passes fuse into the saved rock. Or save this walk as a new one.",
        [
          { text: "Keep scanning", style: "cancel", onPress: () => { setCapturePaused(false); setShowName(false); } },
          { text: "Save as new", onPress: () => { setExtendId(null); setShowName(true); } },
        ],
      );
      return;
    }
    const go = async () => {
      setSaving(true);
      setSavePhase("Saving the face on this phone…");
      await new Promise((resolve) => setTimeout(resolve, 40));
      try {
        const mesh = reconstructSurface(choice.points, { voxelSize: 0.018, maxAxis: 96 });
        if (!mesh) {
          Alert.alert("No surface", "Those samples did not connect into a face. Cover more of the rock.");
          return;
        }
        const depth = readDepthReport();
        const groups = groupedSamples();
        const spacing = medianSpacing(choice.points);
        const depthSource = depthSourceLabel(depth.source, depth.imageHz, groups.depth.length, groups.feature.length);
        noteMeshBuild({
          source: depthSource,
          points: choice.points.length,
          spacingMeters: spacing,
          message: depth.imageHz > 0
            ? `Depth images fed the mesh at ${depth.imageHz}/s.`
            : "No depth image frames were stored, so the face is built from the points the camera hits returned.",
        });
        const description = [
          choice.warning,
          `Depth source: ${depthSource}.`,
          `${choice.points.length} points, ${spacing.toFixed(2)} m apart.`,
          `Camera mesh source: ${capture.source}.`,
          capture.worldVertices ? `Live mesh ${capture.worldVertices} vertices.` : "",
          getScanPhotos().length ? `${getScanPhotos().length} camera photos.` : "",
        ].filter(Boolean).join(" ");
        const photos = getScanPhotos();
        const origin = getScanOrigin();
        if (extendId && match) {
          const scan = useLibrary.getState().scans.find((item) => item.id === extendId);
          if (!scan) throw new Error("The saved rock is no longer on this phone");
          await extendMeshScan({
            scan,
            points: choice.points,
            origin,
            sessionFromScan: match.sessionFromScan,
            photos,
          });
          router.replace(`/rock/${scan.id}`);
          return;
        }
        const id = await saveMeshScan({
          name: name.trim() || "Rock face",
          description: isDetailMode() ? `${description} High detail photos are queued for the PC.`.trim() : description,
          mesh,
          quality: isDetailMode() ? "high" : choice.quality,
          photos,
          origin,
          depthSource,
          depthPointCount: choice.points.length,
          sampleSpacingMeters: spacing,
        });
        const upload = detailSaveChoice(isDetailMode(), photos.length);
        const meshUrl = useLibrary.getState().scans.find((item) => item.id === id)?.meshUrl;
        if ((upload === "upload" || upload === "warn-upload") && meshUrl) {
          setSavePhase(`Queueing ${photos.length} photos for the PC…`);
          const snap = getCaptureSnapshot();
          const bounds = snap.domeCenter
            ? { center: [snap.domeCenter.x, snap.domeCenter.y, snap.domeCenter.z] as [number, number, number], radius: DOME_RADIUS }
            : null;
          await saveDetailPhotos(meshUrl, photos, bounds);
          setSaving(false);
          setSavePhase(null);
          router.replace(`/rock/${id}`);
        } else {
          setSaving(false);
          setSavePhase(null);
          router.replace(`/rock/${id}`);
        }
      } catch (error) {
        Alert.alert("Could not save", error instanceof Error ? error.message : "Try again.");
      } finally {
        setSaving(false);
        setSavePhase(null);
      }
    };
    if (choice.warning) {
      Alert.alert("Rough scan", choice.warning, [
        { text: "Keep scanning", style: "cancel" },
        { text: "Save anyway", onPress: () => void go() },
      ]);
      return;
    }
    await go();
  };

  const savePractice = async () => {
    setSaving(true);
    setSavePhase("practice");
    try {
      const { mesh, points } = practiceBoulder();
      const id = await saveMeshScan({
        name: "Practice boulder",
        description: "Generated in the app so you can learn the plotter. This is not a camera scan.",
        mesh,
        quality: "low",
        points,
        routeName: "Mountain Chicken Direct",
        grade: "V4",
        routeType: "boulder",
        notes: "Practice line on the sample boulder.",
      });
      router.replace(`/rock/${id}`);
    } catch (error) {
      Alert.alert("Could not build the practice boulder", error instanceof Error ? error.message : "Try again.");
    } finally {
      setSaving(false);
      setSavePhase(null);
    }
  };

  const statusLine = ar
    ? `${capture.photoCount} photos · ${capture.detail ? `${capture.coveragePercent}% covered · ` : ""}${capture.paused ? "paused" : capture.tracking} · ${depth.samplesPerSec}/s`
    : "AR camera is not in this install";
  const bottomInset = insets.bottom > 0 ? insets.bottom : Platform.OS === "android" ? 48 : 16;
  const finishLabel = saving
    ? (savePhase && savePhase !== "practice" ? savePhase : "Saving…")
    : showName
      ? (extendId ? `Fuse into ${name}` : "Save this face")
      : "Finish";

  return (
    <View style={styles.fill}>
      {ar ? <ArScanView /> : (
        <View style={styles.fallback}>
          <Text style={styles.fallbackTitle}>The AR camera is not in this install</Text>
          <Text style={styles.fallbackBody}>
            Expo Go and the browser cannot run ARKit or ARCore. Build a development client, open it on the phone, and the scan fills this screen with a live mesh. Until then, use a practice boulder to plot a route on a real 3D model.
          </Text>
        </View>
      )}
      {flash ? <View pointerEvents="none" style={styles.flash} /> : null}
      <View style={styles.overlay} pointerEvents="box-none">
        <View style={[styles.top, { paddingTop: insets.top + 8 }]} pointerEvents="box-none">
          <View style={styles.topRow}>
            <Pressable onPress={() => router.back()} style={styles.back}><Text style={styles.backText}>Back</Text></Pressable>
            <Pressable onPress={() => setTipsOpen((open) => !open)} style={styles.back}>
              <Text style={styles.backText}>{tipsOpen ? "Hide tips" : "Tips"}</Text>
            </Pressable>
          </View>
          {ar ? (
            <View style={styles.badge}>
              <Text style={styles.badgeText} numberOfLines={2}>{statusLine}</Text>
              {capture.detail ? <Text style={styles.tipText} numberOfLines={2}>{capture.warning || capture.coverageHint}</Text> : null}
              {capture.detail ? <SectorRow filled={capture.orbit} /> : null}
              {refineParam ? <Text style={styles.tipText}>Refining {name}. New passes stay in this scan.</Text> : null}
              {tipsOpen ? (
                <ScrollView style={{ maxHeight: Math.min(200, Math.round(windowHeight * 0.28)) }}>
                  <View style={styles.tips}>
                    {capture.detail ? <OrbitRing filled={capture.orbit} /> : <CoverageMap cells={capture.coverage} />}
                    <Text style={styles.tipText}>
                      {capture.detail
                        ? `${capture.coaching} ${MIN_DETAIL_PHOTOS} photos send. ${RECOMMENDED_DETAIL_PHOTOS} is a full walk.`
                        : capture.coaching}
                    </Text>
                    {depth.mode !== "unknown" ? <Text style={styles.tipText}>{depth.message}</Text> : null}
                  </View>
                </ScrollView>
              ) : null}
            </View>
          ) : null}
        </View>
        <View style={styles.spacer} pointerEvents="none" />
        <View style={[styles.dock, { paddingBottom: bottomInset + 8 }]} pointerEvents="box-none">
          <ScrollView style={styles.dockExtra} contentContainerStyle={styles.dockExtraBody} keyboardShouldPersistTaps="handled">
            {match ? (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>
                  {match.confidence === "high" ? "Recognized" : "Maybe"} {match.name}. {match.inliers} marks agree.
                </Text>
                <View style={styles.row}>
                  <Pressable onPress={() => { twist.current -= 0.12; void placeMatch(match, twist.current); }}><Text style={styles.backText}>Twist left</Text></Pressable>
                  <Pressable onPress={() => { twist.current += 0.12; void placeMatch(match, twist.current); }}><Text style={styles.backText}>Twist right</Text></Pressable>
                  <Pressable onPress={() => { setExtendId(match.scanId); setShowName(true); }}><Text style={styles.backText}>Add to this rock</Text></Pressable>
                  <Pressable onPress={() => { setMatch(null); setExtendId(null); clearPlacedMesh(); }}><Text style={styles.backText}>Not this rock</Text></Pressable>
                </View>
              </View>
            ) : null}
            {showName || !ar ? (
              <TextInput
                value={name}
                onChangeText={setCustomName}
                placeholder="Name this face"
                placeholderTextColor={colors.muted}
                style={styles.input}
              />
            ) : null}
          </ScrollView>
          <View style={styles.controls}>
            {ar ? (
              <DockButton
                label={capture.detail ? `High detail · ${capture.photoCount}/${DETAIL_PHOTO_CAP}` : "High detail off"}
                tone={capture.detail ? "sand" : "slate"}
                disabled={saving}
                onPress={() => setDetailMode(!capture.detail)}
              />
            ) : null}
            <View style={styles.controlRow}>
              {ar ? (
                <DockButton
                  label={capture.paused && !showName ? "Resume" : "Pause"}
                  tone="slate"
                  grow
                  disabled={saving}
                  onPress={() => {
                    if (capture.paused) {
                      setCapturePaused(false);
                      setShowName(false);
                    } else {
                      setCapturePaused(true);
                    }
                  }}
                />
              ) : null}
              {ar ? (
                <DockButton
                  label={finishLabel}
                  grow
                  disabled={saving}
                  onPress={() => {
                    if (!showName) {
                      const count = getScanPhotos().length;
                      const choice = detailSaveChoice(isDetailMode(), count);
                      if (choice === "warn-upload") {
                        Alert.alert(
                          "Fewer photos than a full walk",
                          `${count} photos will still upload. About ${RECOMMENDED_DETAIL_PHOTOS} with overlap is better. The cap is ${DETAIL_PHOTO_CAP}.`,
                          [
                            { text: "Keep scanning", style: "cancel" },
                            { text: "Upload these", onPress: () => { setCapturePaused(true); setShowName(true); } },
                          ],
                        );
                        return;
                      }
                      if (choice === "too-few") {
                        Alert.alert(
                          "Not enough photos to send",
                          `High detail sends from ${MIN_DETAIL_PHOTOS} photos. This pass has ${count}. The face can still be saved on the phone.`,
                          [
                            { text: "Keep scanning", style: "cancel" },
                            { text: "Save the face only", onPress: () => { setDetailMode(false); setCapturePaused(true); setShowName(true); } },
                          ],
                        );
                        return;
                      }
                      setCapturePaused(true);
                      setShowName(true);
                      return;
                    }
                    void saveReal();
                  }}
                />
              ) : null}
            </View>
            <DockButton
              label={savePhase === "practice" ? "Working…" : "Practice boulder"}
              tone="slate"
              disabled={saving}
              onPress={() => void savePractice()}
            />
          </View>
        </View>
      </View>
    </View>
  );
}

function DockButton({
  label,
  onPress,
  tone = "copper",
  disabled,
  grow,
}: {
  label: string;
  onPress: () => void;
  tone?: "copper" | "sand" | "slate";
  disabled?: boolean;
  grow?: boolean;
}) {
  const background = tone === "sand" ? colors.sand : tone === "slate" ? colors.slate : colors.copper;
  const ink = tone === "slate" ? colors.chalk : colors.ink;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.dockButton, grow ? styles.dockButtonGrow : null, { backgroundColor: background, opacity: disabled ? 0.45 : pressed ? 0.82 : 1 }]}
    >
      <Text style={[styles.dockButtonText, { color: ink }]} numberOfLines={1}>{label}</Text>
    </Pressable>
  );
}

function SectorRow({ filled }: { filled: boolean[] }) {
  return (
    <View style={styles.sectorRow}>
      {Array.from({ length: 12 }, (_, sector) => {
        const on = Boolean(filled[sector] || filled[12 + sector] || filled[24 + sector]);
        return <View key={sector} style={[styles.sector, on ? styles.cellSolid : styles.cellEmpty]} />;
      })}
    </View>
  );
}

function OrbitRing({ filled }: { filled: boolean[] }) {
  const size = 96;
  return (
    <View style={{ width: size, height: size, marginTop: 4 }}>
      {[0, 1, 2].map((band) =>
        Array.from({ length: 12 }, (_, sector) => {
          const angle = (sector / 12) * Math.PI * 2 - Math.PI / 2;
          const radius = 16 + band * 12;
          const on = filled[band * 12 + sector];
          return (
            <View
              key={`${band}-${sector}`}
              style={{
                position: "absolute",
                left: size / 2 + Math.cos(angle) * radius - 5,
                top: size / 2 + Math.sin(angle) * radius - 5,
                width: 8,
                height: 8,
                borderRadius: 4,
                backgroundColor: on ? (band === 1 ? colors.copper : colors.sand) : colors.line,
              }}
            />
          );
        }),
      )}
    </View>
  );
}

function CoverageMap({ cells }: { cells: CoverageCell[][] }) {
  return (
    <View style={styles.coverage}>
      {[...cells].reverse().map((row, rowIndex) => (
        <View key={rowIndex} style={styles.coverageRow}>
          {row.map((cell, column) => (
            <View
              key={column}
              style={[styles.cell, cell === 2 ? styles.cellSolid : cell === 1 ? styles.cellThin : styles.cellEmpty]}
            />
          ))}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: colors.bg },
  fallback: { flex: 1, justifyContent: "center", padding: space.lg, gap: 12 },
  fallbackTitle: { color: colors.chalk, fontSize: 28, fontWeight: "800" },
  fallbackBody: { color: colors.sand, fontSize: 16, lineHeight: 23 },
  flash: { ...StyleSheet.absoluteFill, backgroundColor: "rgba(246,241,231,0.28)" },
  overlay: { ...StyleSheet.absoluteFill, flexDirection: "column" },
  top: { flexShrink: 1, paddingHorizontal: space.md, gap: 8 },
  topRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  spacer: { flex: 1 },
  back: {
    alignSelf: "flex-start",
    backgroundColor: "rgba(18,20,16,0.78)",
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  backText: { color: colors.sand, fontWeight: "800", fontSize: 16 },
  badge: { alignSelf: "stretch", backgroundColor: "rgba(18,20,16,0.78)", borderRadius: 12, paddingHorizontal: 12, paddingVertical: 8, gap: 6 },
  badgeText: { color: colors.chalk, fontWeight: "700", fontSize: 14 },
  tipText: { color: colors.sand, fontSize: 14, lineHeight: 19 },
  tips: { gap: 6 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 12, marginTop: 8 },
  sectorRow: { flexDirection: "row", gap: 3, marginTop: 2 },
  sector: { flex: 1, height: 8, borderRadius: 2 },
  coverage: { marginTop: 4, gap: 2 },
  coverageRow: { flexDirection: "row", gap: 2 },
  cell: { width: 10, height: 8, borderRadius: 2 },
  cellSolid: { backgroundColor: colors.copper },
  cellThin: { backgroundColor: colors.sand },
  cellEmpty: { backgroundColor: colors.line },
  dock: { flexShrink: 0, paddingHorizontal: space.md, gap: 8, backgroundColor: "rgba(18,20,16,0.55)" },
  dockExtra: { maxHeight: 140, flexGrow: 0 },
  dockExtraBody: { gap: 8 },
  controls: { gap: 8 },
  controlRow: { flexDirection: "row", gap: 8 },
  dockButton: {
    minHeight: 48,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 12,
  },
  dockButtonGrow: { flex: 1 },
  dockButtonText: { fontSize: 16, fontWeight: "800" },
  input: {
    backgroundColor: colors.bgRaised,
    color: colors.chalk,
    borderRadius: 12,
    minHeight: 48,
    paddingHorizontal: 14,
    fontSize: 17,
    borderWidth: 1,
    borderColor: colors.line,
  },
});
