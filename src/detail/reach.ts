export const DEFAULT_DETAIL_URL = "http://192.168.1.147:8787";

export type GatewayProbe = {
  ok: boolean;
  status: number;
  cleartextBlocked: boolean;
  error: string;
  path: string;
};

/** Trim, add http:// when the scheme was left off, and drop a trailing slash. */
export function normalizeGatewayUrl(raw: string): string {
  let url = raw.trim();
  if (!url) url = DEFAULT_DETAIL_URL;
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  return url.replace(/\/+$/, "");
}

export function explainFetchError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/cleartext|CLEARTEXT|not permitted by network security/i.test(message)) {
    return `Android blocked plain HTTP (cleartext). ${message}`;
  }
  return `Network error: ${message}`;
}

export async function probeGateway(rawUrl: string, appKey: string): Promise<GatewayProbe> {
  const url = normalizeGatewayUrl(rawUrl);
  const path = await describePath();
  const native = await nativeProbe(url, appKey.trim());
  if (native) {
    const result = await native;
    return { ...result, error: `${result.error} ${path}`.trim(), path };
  }
  try {
    const health = await fetch(`${url}/health`, { signal: AbortSignal.timeout(6000) });
    const body = (await health.text()).slice(0, 160);
    if (!health.ok) {
      return { ok: false, status: health.status, cleartextBlocked: false, error: `Health HTTP ${health.status}: ${body} ${path}`.trim(), path };
    }
    if (!appKey.trim()) {
      return { ok: true, status: health.status, cleartextBlocked: false, error: `Health OK (${body}). Add the app key before uploading. ${path}`.trim(), path };
    }
    const authed = await fetch(`${url}/v1/jobs/00000000-0000-0000-0000-000000000000`, {
      headers: { authorization: `Bearer ${appKey.trim()}` },
      signal: AbortSignal.timeout(6000),
    });
    if (authed.status === 401) {
      return { ok: false, status: 401, cleartextBlocked: false, error: `The PC answered, but the app key was rejected (401). ${path}`.trim(), path };
    }
    return { ok: true, status: authed.status, cleartextBlocked: false, error: `Connected. ${body} ${path}`.trim(), path };
  } catch (error) {
    const explained = explainFetchError(error);
    return {
      ok: false,
      status: 0,
      cleartextBlocked: /cleartext/i.test(explained),
      error: `${explained} ${path}`.trim(),
      path,
    };
  }
}

async function nativeProbe(url: string, appKey: string) {
  const { probeGatewayNative } = await import("rock-vision");
  return probeGatewayNative(url, appKey);
}

async function describePath(): Promise<string> {
  try {
    const { networkPathNative } = await import("rock-vision");
    const path = await networkPathNative();
    if (!path) return "";
    const parts = [
      path.vpn ? "VPN" : "",
      path.wifi ? "Wi-Fi" : "",
      path.cellular ? "cellular" : "",
    ].filter(Boolean);
    return parts.length ? `(${parts.join(" + ")})` : "";
  } catch {
    return "";
  }
}
