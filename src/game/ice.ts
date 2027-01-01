export const DEFAULT_TURN_WORKER_URL = "https://facerace-turn.blakelapierre.workers.dev";
export const FALLBACK_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];
const FETCH_TIMEOUT_MS = 3000;

export type IceConfigResult = {
  iceServers: RTCIceServer[];
  relayAvailable: boolean;
  reason: string;
  label: string;
};

type CachedIce = {
  url: string;
  result: IceConfigResult;
  expiresAt: number;
};

let sessionCache: CachedIce | null = null;
let inFlight: { url: string; promise: Promise<IceConfigResult> } | null = null;

export function resolveTurnWorkerUrl(): string {
  try {
    if (typeof window !== "undefined") {
      const param = new URLSearchParams(window.location.search).get("turnUrl");
      if (param && /^https?:\/\//i.test(param)) return param;
    }
  } catch {
    /* ignore */
  }
  const envUrl = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_TURN_WORKER_URL;
  return envUrl && /^https?:\/\//i.test(envUrl) ? envUrl : DEFAULT_TURN_WORKER_URL;
}

export function resolveIceTransportPolicy(): RTCIceTransportPolicy | undefined {
  try {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search).get("icePolicy");
      if (p === "relay" || p === "all") return p;
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

function hasTurnUrl(servers: RTCIceServer[]): boolean {
  for (const s of servers) {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    if (urls.some((u) => typeof u === "string" && /^turns?:/i.test(u))) return true;
  }
  return false;
}

function fallbackResult(reason: string): IceConfigResult {
  return {
    iceServers: FALLBACK_ICE_SERVERS,
    relayAvailable: false,
    reason,
    label: "Relay off (direct + backup only)",
  };
}

export function resetIceSessionCache() {
  sessionCache = null;
  inFlight = null;
}

export async function fetchIceConfig(workerUrl = resolveTurnWorkerUrl()): Promise<IceConfigResult> {
  const now = Date.now();
  if (sessionCache && sessionCache.url === workerUrl && now < sessionCache.expiresAt) {
    return sessionCache.result;
  }
  if (inFlight && inFlight.url === workerUrl) {
    return inFlight.promise;
  }

  const promise = (async (): Promise<IceConfigResult> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(workerUrl, {
        method: "GET",
        mode: "cors",
        cache: "no-store",
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const fb = fallbackResult(`http_${res.status}`);
        sessionCache = { url: workerUrl, result: fb, expiresAt: Date.now() + 30 * 60 * 1000 };
        return fb;
      }
      const data = (await res.json()) as {
        iceServers?: RTCIceServer[] | RTCIceServer;
        mode?: string;
        reason?: string;
        ttl?: number;
      };
      const list = Array.isArray(data.iceServers)
        ? data.iceServers
        : data.iceServers
          ? [data.iceServers]
          : [];
      const valid = list.filter((s) => s && (typeof s.urls === "string" || Array.isArray(s.urls)));
      const relayAvailable = valid.length > 0 && hasTurnUrl(valid);
      const result: IceConfigResult = relayAvailable
        ? {
            iceServers: valid,
            relayAvailable: true,
            reason: data.reason || "ok",
            label: "Relay available",
          }
        : {
            iceServers: valid.length > 0 ? valid : FALLBACK_ICE_SERVERS,
            relayAvailable: false,
            reason: data.reason || "stun_only",
            label: "Relay off (direct + backup only)",
          };
      const ttlSec = typeof data.ttl === "number" && data.ttl > 180 ? data.ttl - 120 : 1800;
      sessionCache = {
        url: workerUrl,
        result,
        expiresAt: Date.now() + ttlSec * 1000,
      };
      return result;
    } catch {
      const fb = fallbackResult("fetch_failed");
      sessionCache = { url: workerUrl, result: fb, expiresAt: Date.now() + 30 * 60 * 1000 };
      return fb;
    } finally {
      clearTimeout(timer);
      if (inFlight?.url === workerUrl) inFlight = null;
    }
  })();

  inFlight = { url: workerUrl, promise };
  return promise;
}
