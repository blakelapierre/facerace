import test from "node:test";
import assert from "node:assert/strict";
import {
  handleTurnRequest,
  resetInMemoryState,
  STUN_ONLY,
  DEFAULT_TTL_SECONDS,
  RATE_LIMIT_PER_HOUR,
} from "../src/worker.js";

const FULL_ENV = {
  TURN_KEY_ID: "test-key-id",
  TURN_KEY_API_TOKEN: "test-turn-token",
  CF_ACCOUNT_ID: "test-acct-id",
  CF_ANALYTICS_API_TOKEN: "test-analytics-token",
};

function makeFetchMock({ egressBytes = 1024, analyticsStatus = 200, analyticsErrors = null, turnStatus = 201 } = {}) {
  const calls = { analytics: 0, turn: 0 };
  const fetchImpl = async (url, init) => {
    if (String(url).includes("/graphql")) {
      calls.analytics += 1;
      if (analyticsStatus !== 200) return new Response("err", { status: analyticsStatus });
      return new Response(
        JSON.stringify({
          data: {
            viewer: {
              accounts: [
                {
                  callsTurnUsageAdaptiveGroups: egressBytes > 0 ? [{ sum: { egressBytes } }] : [],
                },
              ],
            },
          },
          errors: analyticsErrors,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (String(url).includes("rtc.live.cloudflare.com")) {
      calls.turn += 1;
      const body = JSON.parse(init.body);
      assert.equal(body.ttl, DEFAULT_TTL_SECONDS);
      if (turnStatus >= 400) return new Response("err", { status: turnStatus });
      return new Response(
        JSON.stringify({
          iceServers: {
            urls: [
              "stun:stun.cloudflare.com:3478",
              "turn:turn.cloudflare.com:3478?transport=udp",
              "turn:turn.cloudflare.com:3478?transport=tcp",
              "turns:turn.cloudflare.com:5349?transport=tcp",
            ],
            username: "mock-user",
            credential: "mock-cred",
          },
        }),
        { status: turnStatus, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("Unexpected URL: " + url);
  };
  return { fetchImpl, calls };
}

test("issues short-lived TURN credentials when under cap and caches analytics for 5m", async () => {
  resetInMemoryState();
  const { fetchImpl, calls } = makeFetchMock({ egressBytes: 50_000_000 });
  const nowMs = Date.UTC(2027, 0, 1, 18, 0, 0);

  const req1 = new Request("https://facerace-turn.blakelapierre.workers.dev/", {
    headers: { Origin: "https://blakelapierre.github.io", "CF-Connecting-IP": "1.2.3.4" },
  });
  const res1 = await handleTurnRequest(req1, FULL_ENV, { fetchImpl, nowMs });
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get("Access-Control-Allow-Origin"), "https://blakelapierre.github.io");
  const body1 = await res1.json();
  assert.equal(body1.mode, "turn");
  assert.equal(body1.reason, "ok");
  assert.equal(body1.ttl, 3600);
  assert.ok(Array.isArray(body1.iceServers));
  assert.equal(body1.iceServers[0].username, "mock-user");
  assert.equal(calls.analytics, 1);
  assert.equal(calls.turn, 1);

  // Second request 2 minutes later uses cached analytics
  const req2 = new Request("https://facerace-turn.blakelapierre.workers.dev/", {
    headers: { Origin: "http://localhost:8080", "CF-Connecting-IP": "1.2.3.4" },
  });
  const res2 = await handleTurnRequest(req2, FULL_ENV, { fetchImpl, nowMs: nowMs + 120_000 });
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get("Access-Control-Allow-Origin"), "http://localhost:8080");
  assert.equal(calls.analytics, 1);
  assert.equal(calls.turn, 2);

  // Third request 6 minutes later refreshes analytics
  const res3 = await handleTurnRequest(req2, FULL_ENV, { fetchImpl, nowMs: nowMs + 360_000 });
  assert.equal(res3.status, 200);
  assert.equal(calls.analytics, 2);
});

test("refuses TURN and returns STUN-only when monthly cap is reached (via test threshold override)", async () => {
  resetInMemoryState();
  const { fetchImpl, calls } = makeFetchMock({ egressBytes: 5_000_000 });
  const req = new Request("https://facerace-turn.blakelapierre.workers.dev/", {
    headers: { "CF-Connecting-IP": "2.3.4.5" },
  });
  const res = await handleTurnRequest(req, FULL_ENV, {
    fetchImpl,
    nowMs: Date.UTC(2027, 0, 1, 18, 0, 0),
    capBytesOverride: 1_000_000, // 1 MB test override
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.mode, "stun-only");
  assert.equal(body.reason, "monthly_cap_reached");
  assert.deepEqual(body.iceServers, STUN_ONLY);
  assert.equal(calls.turn, 0);
});

test("fails closed to STUN-only on missing secrets or analytics errors", async () => {
  resetInMemoryState();
  const req = new Request("https://facerace-turn.blakelapierre.workers.dev/", {
    headers: { "CF-Connecting-IP": "3.4.5.6" },
  });

  // Missing secrets
  const resMissing = await handleTurnRequest(req, { CF_ACCOUNT_ID: "x" });
  const bodyMissing = await resMissing.json();
  assert.equal(bodyMissing.mode, "stun-only");
  assert.equal(bodyMissing.reason, "not_configured");
  assert.deepEqual(bodyMissing.iceServers, STUN_ONLY);

  // Analytics HTTP 500
  resetInMemoryState();
  const { fetchImpl } = makeFetchMock({ analyticsStatus: 500 });
  const resErr = await handleTurnRequest(req, FULL_ENV, { fetchImpl });
  const bodyErr = await resErr.json();
  assert.equal(bodyErr.mode, "stun-only");
  assert.equal(bodyErr.reason, "analytics_error");
  assert.deepEqual(bodyErr.iceServers, STUN_ONLY);
});

test("enforces per-IP hourly rate limit and rejects disallowed CORS origins", async () => {
  resetInMemoryState();
  const { fetchImpl } = makeFetchMock({ egressBytes: 0 });
  const nowMs = Date.UTC(2027, 0, 1, 18, 15, 0);

  // Disallowed origin
  const badOrigin = new Request("https://facerace-turn.blakelapierre.workers.dev/", {
    headers: { Origin: "https://evil.example", "CF-Connecting-IP": "4.5.6.7" },
  });
  const badRes = await handleTurnRequest(badOrigin, FULL_ENV, { fetchImpl, nowMs });
  assert.equal(badRes.status, 403);
  assert.equal(badRes.headers.get("Access-Control-Allow-Origin"), null);

  // Rate limit: 10 allowed, 11th returns 429 + STUN-only
  for (let i = 0; i < RATE_LIMIT_PER_HOUR; i++) {
    const req = new Request("https://facerace-turn.blakelapierre.workers.dev/", {
      headers: { "CF-Connecting-IP": "5.6.7.8" },
    });
    const res = await handleTurnRequest(req, FULL_ENV, { fetchImpl, nowMs });
    assert.equal(res.status, 200);
  }
  const overReq = new Request("https://facerace-turn.blakelapierre.workers.dev/", {
    headers: { "CF-Connecting-IP": "5.6.7.8" },
  });
  const overRes = await handleTurnRequest(overReq, FULL_ENV, { fetchImpl, nowMs });
  assert.equal(overRes.status, 429);
  const overBody = await overRes.json();
  assert.equal(overBody.mode, "stun-only");
  assert.equal(overBody.reason, "rate_limited");
  assert.deepEqual(overBody.iceServers, STUN_ONLY);
});
