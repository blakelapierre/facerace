# FaceRace TURN Credential Worker (`facerace-turn`)

Short-lived Cloudflare Realtime TURN credential issuer for [FaceRace](https://blakelapierre.github.io/facerace/), designed to stay strictly within Cloudflare's free tier (1,000 GB/month TURN egress, free Workers plan).

## Safety & Cost Controls

- **Hard 500 GB/month egress cap**: Before issuing credentials, queries Cloudflare's GraphQL Analytics API (`callsTurnUsageAdaptiveGroups`, summing `egressBytes` across the account for the current UTC calendar month). If usage is `>= 500 GB`, returns STUN-only (`stun:stun.cloudflare.com:3478`). Usage is cached for 5 minutes.
- **Short-lived credentials**: Issued with `ttl: 3600` (1 hour).
- **Per-IP rate limit**: Combines Cloudflare's free per-PoP Workers Rate Limiting binding (`IP_RATE_LIMITER`: 10 requests / 60s per IP) with an in-isolate 10 requests / UTC hour counter.
  - *Limitation*: Both mechanisms are free-tier and best-effort rather than globally atomic. The `ratelimit` binding is eventually consistent within a single Cloudflare PoP and supports 10s/60s windows only; the 10/hour counter is per-isolate and resets on cold start or across isolates/PoPs. Similarly, `caches.default` is a no-op on `workers.dev` (active on custom domains), so the 5-minute analytics cache falls back to isolate memory on `workers.dev`. Durable Objects or a custom domain + WAF Rate Limiting rules can provide strict global enforcement if ever needed.
- **CORS**: Restricted to `https://blakelapierre.github.io` and `http://localhost:*` / `http://127.0.0.1:*` for local development.
- **Fail closed**: Any missing secret, analytics error, or upstream TURN error returns STUN-only (`stun:stun.cloudflare.com:3478`).

## Required Secrets

Set these three secrets on the `facerace-turn` Worker (never commit them):

1. `TURN_KEY_ID` — Realtime TURN key ID (from Cloudflare Dashboard → Realtime → TURN).
2. `TURN_KEY_API_TOKEN` — API token generated when creating the `facerace` TURN key.
3. `CF_ANALYTICS_API_TOKEN` — Cloudflare API token with **Account → Account Analytics → Read** permission scoped to account `d0a72a8027859fba1d2e3f2201d2c1a4`.

`CF_ACCOUNT_ID` is already configured as a plain variable in `wrangler.jsonc`.

## Testing & Deploying

```bash
# Run unit tests (including cap override, rate limit, CORS, and fail-closed tests)
node --test turn-worker/test/worker.test.mjs

# Set secrets with Wrangler (once logged in)
cd turn-worker
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
npx wrangler secret put CF_ANALYTICS_API_TOKEN
npx wrangler deploy
```
