# Margin — Production Cloud Setup Runbook (Vercel Hobby + Neon + Upstash)

This runbook walks through deploying **Margin** cleanly on **Vercel Hobby** (`maxDuration = 60`, 4 MB PDF cap under Vercel's 4.5 MB request body limit), **Neon Postgres** (`pgvector >= 0.8.0`), **Upstash Redis + QStash**, and **GitHub Webhooks**.

---

## Step 1: Provision Neon Postgres & Bootstrap Before Deploy

1. Create a Neon project (PostgreSQL 16/17 with `pgvector >= 0.8.0`) in the region closest to your Vercel deployment (e.g., `us-east-1`).
2. Copy **both** connection strings from the Neon console:
   - **Pooled (`-pooler`)** -> `DATABASE_URL` (used at runtime on Vercel)
   - **Direct (unpooled)** -> `DATABASE_URL_UNPOOLED` (preferred for one-shot DDL bootstrap)
3. Bootstrap the schema idempotently from your terminal (safe to re-run):
   ```bash
   DATABASE_URL_UNPOOLED="postgresql://..." npm run db:bootstrap
   ```
   Verify output confirms `pgvector >= 0.8.0`, all 10 tables, Day 2–4 columns, HNSW/GIN indexes, and `trg_audit_logs_append_only`.
4. Seed the `'default'` demo corpus (4 public Markdown notes, 1 timestamped YouTube transcript, 1 `'private'` runbook canary) AND the `'eval'` workspace (18 golden cases):
   ```bash
   DATABASE_URL="postgresql://..." GEMINI_API_KEY="..." npm run seed:demo
   ```
   *(Optional: pass `--skip-eval` to seed only `'default'`. Re-running `npm run seed:demo` uses SHA-256 `(source_id, content_hash)` diffing and incurs `0` wasted embeddings.)*

---

## Step 2: Provision Upstash Redis & Upstash QStash

1. **Upstash Redis:** Create a serverless Redis database in the same region and copy:
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`
2. **Upstash QStash:** Open the QStash console and copy:
   - `QSTASH_TOKEN`
   - `QSTASH_CURRENT_SIGNING_KEY`
   - `QSTASH_NEXT_SIGNING_KEY`

---

## Step 3: Generate Production Secrets

Generate strong random secrets locally (never commit them):
```bash
openssl rand -hex 32   # -> MARGIN_ADMIN_TOKEN
openssl rand -hex 32   # -> GITHUB_WEBHOOK_SECRET
```

---

## Step 4: Configure Vercel Hobby Environment Variables

Import the repository into Vercel and set the following **Production** environment variables in **Project Settings -> Environment Variables**:

| Variable | Value / Notes | Required |
| :--- | :--- | :--- |
| `DATABASE_URL` | Neon **pooled** (`-pooler`) connection string with `?sslmode=require` | Yes |
| `PG_POOL_MAX` | `5` (serverless-safe default) | Optional |
| `GEMINI_API_KEY` | Your Google Gemini API key | Yes |
| `GEMINI_EMBEDDING_MODEL` | `gemini-embedding-2` | Optional |
| `GEMINI_AGENT_MODEL` | `gemini-3.8-flash` (overrideable anytime via Vercel env vars) | Optional |
| `GEMINI_WORKFLOW_MODEL` | `gemini-3.5-flash-lite` | Optional |
| `GEMINI_AGENT_FALLBACK_ENABLED` | `true` | Optional |
| `GEMINI_AGENT_503_COOLDOWN_MS` | `60000` (60s in-memory cooldown on persistent 503s) | Optional |
| `REFUSAL_SIMILARITY_THRESHOLD` | `0.60` *(Day 6 calibrated floor from v1 `0.45`: `+0.037` above max out-of-scope `0.5627`, `0.125` below min in-scope `0.7252`)* | Yes |
| `APP_BASE_URL` | `https://<your-app>.vercel.app` (public production domain, **no** trailing slash) | Yes |
| `UPSTASH_WORKFLOW_URL` | `https://<your-app>.vercel.app` (matches `APP_BASE_URL`) | Yes |
| `QSTASH_TOKEN` | From Upstash QStash console | Yes |
| `QSTASH_CURRENT_SIGNING_KEY` | From Upstash QStash console | Yes |
| `QSTASH_NEXT_SIGNING_KEY` | From Upstash QStash console | Yes |
| `UPSTASH_REDIS_REST_URL` | From Upstash Redis console | Yes |
| `UPSTASH_REDIS_REST_TOKEN` | From Upstash Redis console | Yes |
| `MARGIN_ADMIN_TOKEN` | 64-char hex secret from Step 3 | Yes |
| `GITHUB_WEBHOOK_SECRET` | 64-char hex secret from Step 3 | Yes |
| `GITHUB_TOKEN` | GitHub PAT (`Contents: Read`) — required only for private repos or higher API rate limits | Optional |
| `GITHUB_WEBHOOK_WORKSPACE_ID` | `default` | Optional |
| `GITHUB_WEBHOOK_ACCESS_LEVEL` | `public` *(private repos automatically force `private`)* | Optional |
| `PUBLIC_UPLOADS_ENABLED` | `true` *(instant kill switch: set `false` to require admin auth for `POST /api/sources`)* | Optional |
| `RATE_LIMIT_SOURCES_PER_HOUR` | `10` *(unauthenticated callers only; admins bypass)* | Optional |
| `RATE_LIMIT_ASK_PER_HOUR` | `30` *(unauthenticated callers only; admins bypass)* | Optional |

> [!CAUTION]
> **Two Critical Production Guardrails**
> 1. **Omit `QSTASH_DEV` in Vercel.** Never set `QSTASH_DEV=true` in production. (Code also enforces `VERCEL_ENV === "production"` -> `isQstashDevMode() === false` as defense-in-depth, and `/api/workflows/ingest` fails closed if QStash signing keys are missing.)
> 2. **Target the Public Production Domain Only.** Point `APP_BASE_URL`, `UPSTASH_WORKFLOW_URL`, and the GitHub webhook strictly to your public production domain (`https://<your-app>.vercel.app` with Deployment Protection disabled for Production)—**never** a protected Vercel Preview URL, or QStash and GitHub callbacks will be rejected with `401`.

Deploy to Production and verify the build succeeds cleanly.

---

## Step 5: Configure GitHub Repository Webhook

In your GitHub repository, open **Settings -> Webhooks -> Add webhook** and enter:

- **Payload URL:** `https://<your-app>.vercel.app/api/webhooks/github` *(public production domain only)*
- **Content type:** `application/json`
- **Secret:** Exact value of `GITHUB_WEBHOOK_SECRET` from Vercel
- **SSL verification:** `Enable SSL verification`
- **Which events would you like to trigger this webhook?:** `Just the push event`
- **Active:** Checked

Save the webhook and confirm the initial `ping` delivery under **Recent Deliveries** returns HTTP `200` with `{"ok":true,"event":"ping"}`.

---

## Step 6: Run Live Production Smoke Verification

Run the non-destructive post-deploy smoke test against your live production URL:

```bash
MARGIN_BASE_URL="https://<your-app>.vercel.app" \
MARGIN_ADMIN_TOKEN="<your-admin-token>" \
GITHUB_WEBHOOK_SECRET="<your-webhook-secret>" \
npm run verify:prod
```

This verifies:
1. `/`, `/library`, `/eval` return HTTP `200`.
2. Unauthenticated `GET /api/audit-logs` (`403`), `POST /api/eval/run` (`403`), invalid admin token (`401`), unsigned `POST /api/workflows/ingest` (`401`/`403`), invalid GitHub HMAC (`401`), and valid GitHub `ping` (`200`).
3. Live public `POST /api/ask` (`workflow` mode) returns grounded SSE `citations` with `0` private canary/title leakage and `0` SSE errors.
4. Admin `GET /api/sources` sees the indexed `'private'` runbook while public `GET /api/sources` hides it.

---

## Optional: Populate Live `/eval` Scorecard Immediately After Deploy

Because `npm run seed:demo` already seeded the `'eval'` workspace fixtures and 18 golden cases, you can trigger an initial persisted Golden Eval run on Neon so public visitors immediately see a live scorecard on `/eval`:

```bash
curl -X POST "https://<your-app>.vercel.app/api/eval/run" \
  -H "Authorization: Bearer <your-admin-token>" \
  -H "Content-Type: application/json" \
  -d '{"executionMode":"workflow","retrievalMode":"hybrid","label":"prod-v2-calibrated"}'
```

*(Alternatively, visit `https://<your-app>.vercel.app/eval`, toggle Admin Mode with your `MARGIN_ADMIN_TOKEN`, and click **Run Eval** to capture `prod-v2-calibrated` alongside `v1-baseline` / `prod-v1-pilot`.)*
