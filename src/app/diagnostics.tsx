import { useEffect, useState, useSyncExternalStore } from "react";
import { Image, ScrollView, StyleSheet, Text } from "react-native";
import { BigButton } from "../components/ui";
import { readDepthReport, subscribeDepthReport } from "../device/depthReport";
import { readMeshBuild, subscribeMeshBuild } from "../device/meshBuild";
import { readTextureReport, subscribeTextureReport } from "../device/textureReport";
import { readTrace, setSafeViewer, subscribeTrace } from "../device/diagnostics";
import { readDetailJob, retryDetailUpload, type DetailJobFile } from "../detail/job";
import { formatUploadStatus } from "../detail/policy";
import { useLibrary } from "../state/useLibrary";
import { colors, space } from "../theme/theme";

export default function DiagnosticsScreen() {
  const trace = useSyncExternalStore(subscribeTrace, readTrace, readTrace);
  const depth = useSyncExternalStore(subscribeDepthReport, readDepthReport, readDepthReport);
  const texture = useSyncExternalStore(subscribeTextureReport, readTextureReport, readTextureReport);
  const meshBuild = useSyncExternalStore(subscribeMeshBuild, readMeshBuild, readMeshBuild);
  const [showPhoto, setShowPhoto] = useState(false);
  const scans = useLibrary((state) => state.scans);
  const [jobs, setJobs] = useState<{ name: string; meshUrl: string; job: DetailJobFile | null }[]>([]);
  const [retryNote, setRetryNote] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => {
      void Promise.all(scans.map(async (scan) => {
        if (!scan.meshUrl) return null;
        return { name: scan.name, meshUrl: scan.meshUrl, job: await readDetailJob(scan.meshUrl) };
      })).then((rows) => {
        if (alive) setJobs(rows.filter((row): row is { name: string; meshUrl: string; job: DetailJobFile | null } => Boolean(row)));
      });
    };
    load();
    const timer = setInterval(load, 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [scans]);
  const latest = jobs[0];
  return (
    <ScrollView contentContainerStyle={styles.body}>
      <Text style={styles.title}>Diagnostics</Text>
      <Text style={styles.bodyText}>
        If the app closes by itself, reopen it and come back here. The last screen is saved on the phone before the graphics code runs.
      </Text>
      <Text style={styles.label}>Last screen</Text>
      <Text style={styles.value}>{trace.lastScreen || "none"}</Text>
      <Text style={styles.meta}>{trace.lastScreenAt}</Text>
      <Text style={styles.label}>Previous session ended on</Text>
      <Text style={styles.value}>{endedOn(trace.lastClosedWhile)}</Text>
      <Text style={styles.label}>Depth</Text>
      <Text style={styles.value}>{depth.mode} · {depth.source}</Text>
      <Text style={styles.meta}>{depth.imageHz} image frames/sec · {depth.samplesPerSec} points/sec · {depth.total} points this scan</Text>
      <Text style={styles.bodyText}>{depth.message}</Text>
      {depth.lastError ? <Text style={styles.meta}>Depth image note: {depth.lastError}</Text> : null}
      <Text style={styles.label}>Saved face</Text>
      <Text style={styles.value}>{meshBuild ? `${meshBuild.source} · ${meshBuild.points} points · ${meshBuild.spacingMeters.toFixed(2)} m apart` : "No face saved this session"}</Text>
      {meshBuild ? <Text style={styles.bodyText}>{meshBuild.message}</Text> : null}
      <Text style={styles.label}>High detail upload</Text>
      {jobs.length === 0 ? <Text style={styles.bodyText}>No saved faces on this phone.</Text> : null}
      {jobs.map((row) => (
        <Text key={row.meshUrl} style={styles.bodyText}>
          {row.name}: {formatUploadStatus(row.job)}
          {row.job?.gateway ? `\nGateway: ${row.job.gateway}` : ""}
          {row.job?.report ? `\n${row.job.report.triangles.toLocaleString()} triangles · ${(row.job.report.glbBytes / 1_000_000).toFixed(1)} MB · ${row.job.report.seconds}s` : ""}
        </Text>
      ))}
      {latest ? (
        <BigButton
          label="Retry upload"
          tone="slate"
          onPress={() => {
            void retryDetailUpload(latest.meshUrl).then(setRetryNote);
          }}
        />
      ) : null}
      {retryNote ? <Text style={styles.bodyText}>{retryNote}</Text> : null}
      {latest?.job?.report?.options ? <Text style={styles.meta}>{latest.job.report.options}</Text> : null}
      <Text style={styles.label}>Face photo</Text>
      <Text style={styles.value}>{texture.keyframesCaptured} frames kept · {texture.keyframesUsed} used in the bake</Text>
      <Text style={styles.meta}>
        {texture.textureWidth}×{texture.textureHeight} · {texture.textureBytes} bytes · {texture.paintedVertices} colored vertices · view {texture.load}
      </Text>
      <Text style={styles.bodyText}>{texture.message}</Text>
      {texture.loadError ? <Text style={styles.value}>{texture.loadError}</Text> : null}
      {texture.jpgUri ? (
        <BigButton label={showPhoto ? "Hide texture image" : "Show texture image"} tone="slate" onPress={() => setShowPhoto((value) => !value)} />
      ) : null}
      {showPhoto && texture.jpgUri ? (
        <Image source={{ uri: texture.jpgUri }} style={styles.photo} resizeMode="contain" />
      ) : null}
      <Text style={styles.label}>Last error</Text>
      <Text style={styles.value}>{trace.lastError ?? "None"}</Text>
      {trace.lastErrorAt ? <Text style={styles.meta}>{trace.lastErrorAt}</Text> : null}
      <Text style={styles.bodyText}>
        Safe mode keeps the model as numbers only. Drawing the rock stays off, which is how you can tell a crash apart from a bad file.
      </Text>
      <BigButton
        label={trace.safeViewer ? "Safe mode is on" : "Turn on safe mode"}
        tone={trace.safeViewer ? "sand" : "slate"}
        onPress={() => setSafeViewer(!trace.safeViewer)}
      />
      {trace.history.length > 0 ? <Text style={styles.label}>Earlier closes</Text> : null}
      {trace.history.map((event) => (
        <Text key={`${event.at}-${event.screen}`} style={styles.meta}>
          {event.at} · {event.screen} · {event.message}
        </Text>
      ))}
    </ScrollView>
  );
}

function endedOn(value: string | null): string {
  if (!value || value === "diagnostics") return value ? "Diagnostics" : "No previous session";
  return value;
}

const styles = StyleSheet.create({
  body: { padding: space.lg, gap: 10, paddingBottom: 40 },
  title: { color: colors.chalk, fontSize: 32, fontWeight: "800" },
  bodyText: { color: colors.sand, fontSize: 16, lineHeight: 22 },
  label: { color: colors.copper, fontWeight: "800", marginTop: 8 },
  value: { color: colors.chalk, fontSize: 18, fontWeight: "700" },
  meta: { color: colors.muted, fontSize: 14 },
  photo: { width: "100%", height: 280, backgroundColor: colors.bgRaised, borderRadius: 12 },
});
