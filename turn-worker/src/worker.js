// Cloudflare Worker: short-lived Realtime TURN credentials for FaceRace
// Enforces a 500 GB/month account egress cap (well under the 1,000 GB free tier),
// per-IP rate limiting, strict CORS, and fail-closed STUN-only fallback.

export const STUN_ONLY = [{ urls: "stun:stun.cloudflare.com:3478" }];
export const DEFAULT_TTL_SECONDS = 3600;
export const MONTHLY_CAP_BYTES = 500 * 1000 * 1000 * 1000; // 500 GB (decimal, conservative)
export const USAGE_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const RATE_LIMIT_PER_HOUR = 10;

const ALLOWED_ORIGINS = new Set(["https://blakelapierre.github.io"]);
const LOCALHOST_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

const TURN_USAGE_QUERY = `
query TurnMonthlyEgress($accountId: string!, $dateFrom: Date!, $dateTo: Date!) {
  viewer {
    accounts(filter: { accountTag: $accountId }) {
      callsTurnUsageAdaptiveGroups(
        filter: { date_geq: $dateFrom, date_leq: $dateTo }
        limit: 1000
      ) {
        sum {
          egressBytes
        }
      }
    }
  }
}
`;

// Best-effort isolate-scoped caches (free tier; no KV/DO required).
let usageCache = null;
const ipHits = new Map();

export function resetInMemoryState() {
  usageCache = null;
  ipHits.clear();
}

export function isAllowedOrigin(origin) {
  if (!origin) return true; // non-browser clients (e.g. curl)
  return ALLOWED_ORIGINS.has(origin) || LOCALHOST_RE.test(origin);
}

function corsHeaders(origin) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Vary: "Origin",
  };
  if (origin && isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return headers;
}

function jsonResponse(body, status, origin, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), ...extraHeaders },
  });
}

function stunOnlyResponse(reason, origin, status = 200, extraHeaders = {}) {
  return jsonResponse(
    {
      iceServers: STUN_ONLY,
      mode: "stun-only",
      reason,
      ttl: 0,
    },
    status,
    origin,
    extraHeaders,
  );
}

function utcMonthWindow(nowMs) {
  const now = new Date(nowMs);
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const tomorrow = new Date(nowMs + 24 * 60 * 60 * 1000);
  const toY = tomorrow.getUTCFullYear();
  const toM = String(tomorrow.getUTCMonth() + 1).padStart(2, "0");
  const toD = String(tomorrow.getUTCDate()).padStart(2, "0");
  return {
    monthKey: `${year}-${month}`,
    dateFrom: `${year}-${month}-01`,
    dateTo: `${toY}-${toM}-${toD}`,
  };
}

function utcHourBucket(nowMs) {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${d.getUTCDate()}-${d.getUTCHours()}`;
}

function getClientIp(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get("X-Forwarded-For");
  if (xff) return xff.split(",")[0].trim();
  return "unknown";
}

function checkRateLimit(ip, nowMs, limit = RATE_LIMIT_PER_HOUR) {
  const bucket = utcHourBucket(nowMs);
  if (ipHits.size > 2000) {
    for (const [k, v] of ipHits) {
      if (v.bucket !== bucket) ipHits.delete(k);
    }
  }
  const existing = ipHits.get(ip);
  if (!existing || existing.bucket !== bucket) {
    ipHits.set(ip, { bucket, count: 1 });
    return { allowed: true, remaining: Math.max(0, limit - 1) };
  }
  if (existing.count >= limit) {
    return { allowed: false, remaining: 0 };
  }
  existing.count += 1;
  return { allowed: true, remaining: Math.max(0, limit - existing.count) };
}

async function getMonthlyEgressBytes(env, nowMs, fetchImpl) {
  const { monthKey, dateFrom, dateTo } = utcMonthWindow(nowMs);

  // 1. Check isolate-scoped cache
  if (usageCache && usageCache.monthKey === monthKey && nowMs < usageCache.expiresAt) {
    return { ok: true, bytes: usageCache.bytes, cached: true };
  }

  // 2. Check Cloudflare Cache API (free; active on custom domains, no-op on workers.dev)
  const cacheUrl = `https://internal.facerace-turn.cache/usage/${monthKey}`;
  let defaultCache = null;
  try {
    if (typeof caches !== "undefined" && caches.default) {
      defaultCache = caches.default;
      const hit = await defaultCache.match(cacheUrl);
      if (hit) {
        const cachedData = await hit.json();
        if (typeof cachedData?.bytes === "number") {
          usageCache = { monthKey, bytes: cachedData.bytes, expiresAt: nowMs + USAGE_CACHE_TTL_MS };
          return { ok: true, bytes: cachedData.bytes, cached: true };
        }
      }
    }
  } catch {
    // Ignore cache API errors; proceed to live query
  }

  // 3. Query Cloudflare GraphQL Analytics API
  const res = await fetchImpl("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.CF_ANALYTICS_API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: TURN_USAGE_QUERY,
      variables: {
        accountId: env.CF_ACCOUNT_ID,
        dateFrom,
        dateTo,
      },
    }),
  });

  if (!res.ok) {
    return { ok: false, error: `analytics_http_${res.status}` };
  }

  const payload = await res.json();
  if (payload?.errors && payload.errors.length > 0) {
    return { ok: false, error: "analytics_graphql_error" };
  }

  const accounts = payload?.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return { ok: false, error: "analytics_empty_account" };
  }

  const groups = accounts[0]?.callsTurnUsageAdaptiveGroups;
  if (!Array.isArray(groups)) {
    return { ok: false, error: "analytics_missing_groups" };
  }

  let totalBytes = 0;
  for (const row of groups) {
    const egress = Number(row?.sum?.egressBytes ?? 0);
    if (!Number.isFinite(egress) || egress < 0) {
      return { ok: false, error: "analytics_invalid_number" };
    }
    totalBytes += egress;
  }

  usageCache = { monthKey, bytes: totalBytes, expiresAt: nowMs + USAGE_CACHE_TTL_MS };

  if (defaultCache) {
    try {
      await defaultCache.put(
        cacheUrl,
        new Response(JSON.stringify({ bytes: totalBytes, at: nowMs }), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": `public, max-age=${Math.floor(USAGE_CACHE_TTL_MS / 1000)}`,
          },
        }),
      );
    } catch {
      // Best-effort cache write
    }
  }

  return { ok: true, bytes: totalBytes, cached: false };
}

function normalizeIceServers(raw) {
  if (!raw) return null;
  const list = Array.isArray(raw) ? raw : [raw];
  const valid = list.filter((s) => s && (typeof s.urls === "string" || Array.isArray(s.urls)));
  return valid.length > 0 ? valid : null;
}

/**
 * Core request handler. `testOptions` is only passed by unit tests, never from
 * incoming requests or production Worker env, so prod cannot override the cap.
 */
export async function handleTurnRequest(request, env, testOptions = {}) {
  const origin = request.headers.get("Origin");
  const fetchImpl = testOptions.fetchImpl ?? fetch;
  const nowMs = testOptions.nowMs ?? Date.now();
  const capBytes = typeof testOptions.capBytesOverride === "number" ? testOptions.capBytesOverride : MONTHLY_CAP_BYTES;
  const rateLimit = typeof testOptions.rateLimitOverride === "number" ? testOptions.rateLimitOverride : RATE_LIMIT_PER_HOUR;

  try {
    if (!isAllowedOrigin(origin)) {
      return stunOnlyResponse("origin_not_allowed", origin, 403);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (request.method !== "GET" && request.method !== "POST") {
      return stunOnlyResponse("method_not_allowed", origin, 405);
    }

    // Per-IP rate limit (checked before any upstream API calls)
    const ip = getClientIp(request);
    if (env?.IP_RATE_LIMITER && typeof env.IP_RATE_LIMITER.limit === "function") {
      const burst = await env.IP_RATE_LIMITER.limit({ key: `ip:${ip}` });
      if (!burst.success) {
        return stunOnlyResponse("rate_limited", origin, 429, {
          "Retry-After": "60",
          "X-RateLimit-Remaining": "0",
        });
      }
    }
    const rl = checkRateLimit(ip, nowMs, rateLimit);
    if (!rl.allowed) {
      const nextHourMs = (Math.floor(nowMs / 3600000) + 1) * 3600000;
      const retryAfter = Math.max(1, Math.ceil((nextHourMs - nowMs) / 1000));
      return stunOnlyResponse("rate_limited", origin, 429, {
        "Retry-After": String(retryAfter),
        "X-RateLimit-Remaining": "0",
      });
    }

    // Fail closed if secrets/configuration are missing
    if (!env?.TURN_KEY_ID || !env?.TURN_KEY_API_TOKEN || !env?.CF_ACCOUNT_ID || !env?.CF_ANALYTICS_API_TOKEN) {
      return stunOnlyResponse("not_configured", origin, 200, {
        "X-RateLimit-Remaining": String(rl.remaining),
      });
    }

    // Enforce monthly egress cap via GraphQL Analytics
    const usage = await getMonthlyEgressBytes(env, nowMs, fetchImpl);
    if (!usage.ok) {
      console.error(JSON.stringify({ event: "analytics_error", detail: usage.error }));
      return stunOnlyResponse("analytics_error", origin, 200, {
        "X-RateLimit-Remaining": String(rl.remaining),
      });
    }

    if (usage.bytes >= capBytes) {
      console.warn(JSON.stringify({ event: "monthly_cap_reached", bytes: usage.bytes, capBytes }));
      return stunOnlyResponse("monthly_cap_reached", origin, 200, {
        "X-RateLimit-Remaining": String(rl.remaining),
      });
    }

    // Issue short-lived TURN credentials (1 hour)
    const turnUrl = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`;
    const turnRes = await fetchImpl(turnUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttl: DEFAULT_TTL_SECONDS }),
    });

    if (!turnRes.ok) {
      console.error(JSON.stringify({ event: "turn_api_error", status: turnRes.status }));
      return stunOnlyResponse("turn_api_error", origin, 200, {
        "X-RateLimit-Remaining": String(rl.remaining),
      });
    }

    const turnData = await turnRes.json();
    const iceServers = normalizeIceServers(turnData?.iceServers);
    if (!iceServers) {
      console.error(JSON.stringify({ event: "turn_invalid_payload" }));
      return stunOnlyResponse("turn_api_error", origin, 200, {
        "X-RateLimit-Remaining": String(rl.remaining),
      });
    }

    return jsonResponse(
      {
        iceServers,
        mode: "turn",
        reason: "ok",
        ttl: DEFAULT_TTL_SECONDS,
      },
      200,
      origin,
      { "X-RateLimit-Remaining": String(rl.remaining) },
    );
  } catch (err) {
    console.error(JSON.stringify({ event: "unhandled_error", message: String(err) }));
    return stunOnlyResponse("error", origin, 200);
  }
}

export default {
  async fetch(request, env) {
    return handleTurnRequest(request, env);
  },
};
