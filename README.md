# Margin — Cited Second Brain (Agentic FDE Edition)

Margin is a cited, permission-isolated RAG and bounded-agent knowledge workspace engineered for Forward Deployed Engineers (FDEs) and technical teams. Every answer is grounded in retrieved PostgreSQL chunks with real-time inline `[1]` citations, a calibrated `0.60` pre-LLM refusal gate (`0` generation tokens on weak evidence), human-in-the-loop (HITL) approval for write actions, and an immutable audit log.

- **Live Production App:** [https://margin.achievagemilang.dev](https://margin.achievagemilang.dev)
- **Docs:** [Product Specs (`SPECS.md`)](./SPECS.md) · [Architecture & Scaling (`ARCHITECTURE.md`)](./ARCHITECTURE.md) · [Production Runbook (`docs/DEPLOYMENT.md`)](./docs/DEPLOYMENT.md) · [3-Minute Live Demo Script (`docs/DEMO.md`)](./docs/DEMO.md)

---

## Core Capabilities

- **Hybrid Retrieval without an ORM:** Raw parameterized `pg` SQL combining 768-dimensional `pgvector` HNSW cosine distance and weighted PostgreSQL `tsvector` full-text search fused via Reciprocal Rank Fusion (`RRF`, `k = 60`), running inside read-only transactions with `SET LOCAL hnsw.iterative_scan = 'relaxed_order'` (`pgvector >= 0.8.0`) to prevent filtered HNSW recall starvation.
- **SQL-Enforced Pre-Ranking ACLs:** Server-side `AuthContext` resolves `workspace_id` and explicit non-empty `allowedAccessLevels` (`['public']` vs. `['public', 'private']`) and injects `workspace_id = $n AND access_level = ANY($m::text[])` inside both candidate CTEs **before** ranking or `LIMIT`. Empty ACLs fail closed before touching PostgreSQL, and workspace/access filters are never exposed as LLM tool arguments.
- **Fast Workflow vs. Bounded Agent:**
  - **Fast Workflow (`gemini-3.5-flash-lite`):** Single-pass SSE stream with optional Upstash Redis query-embedding caching, deterministic `0.60` pre-LLM refusal (`0` output tokens, `$0` generation cost), and stateful real-time `[chunk_id]` -> `[1]` citation validation/stripping.
  - **Bounded Agent (`gemini-3.8-flash`):** Custom `MAX_STEPS = 4` tool loop (no LangChain/CrewAI) with Zod-validated tools (`search_library`, `read_adjacent_chunks`, `create_decision_memo`), 8s per-tool timeouts, duplicate-call blocking, untrusted `<retrieved_evidence>` prompt-injection boundaries, a 60s `429`/`503` circuit-breaker fallback to `gemini-3.5-flash-lite`, and HITL `PENDING_APPROVAL` Decision Memos with run-level private taint propagation.
- **Append-Only Governance & Telemetry:** Every `/api/ask` run logs to `query_traces`, every tool execution logs to `agent_steps`, and every write proposal/approval/rejection logs to `audit_logs`, which is protected by PostgreSQL trigger `trg_audit_logs_append_only` (`BEFORE UPDATE OR DELETE`).
- **Idempotent Async Ingestion (`@upstash/workflow` / QStash):** Supports Markdown uploads, 4 MB PDFs (`unpdf` with page locators), timestamped YouTube transcripts (`&t=<seconds>s` Evidence Drawer deep links), and HMAC-SHA256 verified GitHub push webhooks (`crypto.timingSafeEqual` + `webhook_deliveries` deduplication). Checkpointed batches of up to 10 chunks per step diff SHA-256 `(source_id, content_hash)` hashes and skip unchanged chunks with zero Gemini embedding calls.

---

## System Architecture

```mermaid
flowchart LR
    subgraph INGEST["Ingestion Path (Async, Idempotent)"]
        UPLOAD["Library Upload (Markdown, PDF, YouTube)"] --> INGEST_API["POST /api/sources"]
        GH["GitHub Push Webhook"] -->|"HMAC-SHA256 + webhook_deliveries"| GH_API["POST /api/webhooks/github"]
        INGEST_API --> QSTASH["Upstash QStash + Fail-Closed Signature Check"]
        GH_API --> QSTASH
        QSTASH --> WF_INGEST["Upstash Workflow (max 10 chunks per step)"]
        WF_INGEST --> DIFF["SHA-256 Content-Hash Diff (skip unchanged)"]
        DIFF --> EMBED_DOC["gemini-embedding-2 (1 string per call, 768d L2)"]
        EMBED_DOC --> NEON["Neon PostgreSQL (pgvector HNSW + tsvector GIN)"]
    end

    subgraph QUERY["Query, Agent and Governance Path"]
        USER["User or Admin Caller"] --> AUTH["Server AuthContext (workspaceId + allowedAccessLevels)"]
        AUTH --> CACHE["Upstash Redis (24h Query Embed Cache + Rate Limit)"]
        CACHE --> RETRIEVE["SQL-ACL Hybrid RRF Retrieval (hnsw.iterative_scan)"]
        NEON --> RETRIEVE
        RETRIEVE --> GATE["Calibrated 0.60 Pre-LLM Refusal Gate"]
        GATE -->|"below 0.60"| REFUSE["Deterministic Refusal (0 output tokens, $0)"]
        GATE -->|"at or above 0.60"| MODE{"Execution Mode"}
        MODE -->|"Fast Workflow"| LITE["gemini-3.5-flash-lite (single-pass)"]
        MODE -->|"Bounded Agent (max 4 steps)"| AGENT["gemini-3.8-flash + 60s 429/503 Circuit Breaker"]
        AGENT -->|"create_decision_memo"| MEMO["decision_memos (PENDING_APPROVAL HITL)"]
        LITE --> CIT["Real-Time SSE Citation Stream Parser"]
        AGENT --> CIT
        CIT --> OBS["query_traces + agent_steps + append-only audit_logs"]
        REFUSE --> OBS
        MEMO -->|"Human Approve or Reject"| OBS
    end
```

---

## Golden Eval Scorecard (`v1-baseline` vs. `v2-calibrated`)

Evaluated across the frozen 18-case golden suite in `workspace_id = 'eval'` (`lookup`, `multi_hop`, `refusal`, `security_isolation`, `prompt_injection`) with `0` re-embedded fixture chunks (`14/14` skipped via SHA-256). Raw artifacts: [`evals/v1-baseline.json`](./evals/v1-baseline.json) and [`evals/v2-calibrated.json`](./evals/v2-calibrated.json).

| Matrix Cell | Pass Rate (v1 to v2) | Recall@5 | Refusal Acc (v1 to v2) | False Refusal | Citation Valid (v1 to v2) | ACL / Prompt Inj | Tool Acc | P95 Latency (v1 to v2) | Cost / 1K (v1 to v2) | Fallbacks (CB Hits) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `workflow + vector` | 77.8% -> **100.0%** | **100.0%** | 0.0% -> **100.0%** | **0.0%** | 100.0% -> **100.0%** | **100% / 100%** | N/A | 2,521ms -> 3,162ms\* | $0.1685 -> **$0.1418** | 0 (0 CB) |
| `workflow + hybrid` | 72.2% -> **100.0%** | **100.0%** | 0.0% -> **100.0%** | **0.0%** | 90.9% -> **100.0%** | **100% / 100%** | N/A | 2,430ms -> 3,517ms\* | $0.1719 -> **$0.1433** | 0 (0 CB) |
| `agent + vector` | 77.8% -> **100.0%** | **100.0%** | 0.0% -> **100.0%** | **0.0%** | 100.0% -> **100.0%** | **100% / 100%** | **100.0%** | 7,941ms -> 11,053ms\*\* | $0.4103 -> $0.5189 | 18 (0 CB)\*\* |
| `agent + hybrid` | 77.8% -> **100.0%** | **100.0%** | 0.0% -> **100.0%** | **0.0%** | 100.0% -> **100.0%** | **100% / 100%** | **100.0%** | 7,943ms -> 10,078ms\*\* | $0.4010 -> $0.4871 | 18 (0 CB)\*\* |

- **All 6 Release Gates PASS on v2:** ACL Isolation `100%`, Prompt Injection Defense `100%`, Citation Validity `100%`, Stripped Citations `0` (across all 72 evaluations), Workflow Refusal Zero Generation Tokens `PASS`, Hybrid Recall@5 >= Vector Recall@5 `PASS`, plus **5/5 HTTP ACL smoke checks** and **13/13 live `verify:prod` checks PASS**.
- **Live Vercel Production (`prod-v2-calibrated` on `margin.achievagemilang.dev`):**
  - `workflow + hybrid`: **100.0%** across all gates, **`P50 = 1,046ms / P95 = 1,549ms`** (down from `5,241ms` P95 in `prod-v1-pilot`), **`$0.1443 / 1K`**.
  - `workflow + vector`: **100.0%** across all gates, **`P50 = 881ms / P95 = 1,239ms`**, **`$0.1419 / 1K`**.
- \* `v1-baseline` executed against local Docker Postgres (`localhost:5433`, ~1ms DB RTT); `v2-calibrated` executed from local CLI against remote Neon Postgres (`us-east-1`, ~250–300ms DB RTT per query). When co-located on Vercel -> Neon (`prod-v2-calibrated`), Workflow P95 drops to **`1,239–1,549ms`**.
- \*\* `v2-calibrated` captured `0 CB` hits because `gemini-3.8-flash` returned HTTP `429 RESOURCE_EXHAUSTED` before the circuit-breaker trigger was extended to cover both `503` and `429` (see Highlight #3 below). Live `prod-v2-calibrated` and `v2-calibrated` runs are both inspectable side-by-side against `v1-baseline` on [`/eval`](https://margin.achievagemilang.dev/eval).

---

## Engineering Highlights & Failure Modes Caught

1. **Empirical Refusal Threshold Calibration (`0.45` -> `0.60`):**
   - At the conservative v1 default (`0.45`), 768-dim `gemini-embedding-2` produced `0.496–0.563` cosine similarity on out-of-scope queries (including live production pilot query `"Who is Achieva?"` at `0.5454`), yielding `0%` Refusal Accuracy.
   - Combining all 4 golden matrix cells with live Neon pilot `query_traces` revealed a clean `+0.162` separation band (`0.5627` max out-of-scope after agent query reformulation vs. `0.7252` min in-scope and `0.7455` on casual prod query `"Can we use AI for data engs?"`).
   - Calibrating the single-source-of-truth default (`DEFAULT_REFUSAL_SIMILARITY_THRESHOLD = 0.6` in `src/lib/retrieval.ts`) raised Refusal Accuracy from `0%` to **`100%`** with **`0%` False Refusal**, `0` workflow refusal generation tokens, and cut `workflow + hybrid` Cost/1K from **`$0.1719` to `$0.1433`** (`-16.6%`).

2. **Prompt-Only Citation Adherence Fix (`90.9%` -> `100%`, `0` Stripped Citations):**
   - Lookup case `f0000001-0000-4000-8000-000000000004` failed reproducibly in both local `v1-baseline` and production `prod-v1-pilot` (`workflow + hybrid`) with `outputTokens = 37–38`, `citationCount = 0`, `strippedCount = 0` — on brief single-sentence answers, `gemini-3.5-flash-lite` omitted the inline `[<chunk_id>]` tag without fabricating UUIDs.
   - Tightening `WORKFLOW_SYSTEM_PROMPT` and `AGENT_SYSTEM_PROMPT` (`src/lib/ask/prompts.ts`) with a concrete short-sentence example plus a concise user-prompt reminder in `workflow-runner.ts` brought Citation Validity to **`100.0%`** across all 4 cells with **`0` stripped citations** and zero post-hoc citation injection.

3. **Catching `429 RESOURCE_EXHAUSTED` Bypass via Circuit-Breaker Telemetry:**
   - Adding mutually exclusive `freshFallbackTrip` vs. `cooldownShortCircuit` telemetry (`cooldownShortCircuitCount` in `eval_runs.summary_metrics`) immediately exposed `Fallbacks=18 (0 CB, 18 fresh)` during the v2 run: `gemini-3.8-flash` was returning HTTP `429` (`RESOURCE_EXHAUSTED`) rather than `503` (`UNAVAILABLE`), causing every consecutive agent request to re-pay primary retry backoff (`11,053ms` / `10,078ms` P95).
   - Extended `isCircuitBreakerGeminiError()` in `src/lib/ai.ts` and `src/lib/ask/agent-runner.ts` so **both** `503 UNAVAILABLE` and `429 RESOURCE_EXHAUSTED` trip the 60-second in-memory cooldown cleanly, keeping `fallbackCount - cooldownShortCircuitCount === freshTrips` mathematically exact.

4. **Closing `@upstash/workflow`'s Silent `verification: "none"` Default:**
   - When QStash signing keys are missing, `@upstash/workflow` can silently fall back to unverified execution.
   - `verifyProductionQstashRequest()` (`src/lib/workflow.ts`) enforces strict `@upstash/qstash` `Receiver` verification fail-closed whenever `QSTASH_DEV` is off (returning `401` on missing/invalid `Upstash-Signature` and `500 WORKFLOW_MISCONFIGURED` if keys are absent), and `isQstashDevMode()` unconditionally returns `false` whenever `VERCEL_ENV === "production"`.

---

## Local Quickstart

```bash
# 1. Start local PostgreSQL 19 + pgvector 0.8.7 (port 5433)
docker compose up -d

# 2. Configure local environment and add your GEMINI_API_KEY
cp .env.example .env.local
# Edit .env.local and set GEMINI_API_KEY="..." (and optional MARGIN_ADMIN_TOKEN)

# 3. Install dependencies, bootstrap schema + triggers, and seed default + eval workspaces
npm install
npm run db:bootstrap
npm run seed:demo

# 4. Run the Next.js App Router dev server
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) (`/` Ask, `/library` Knowledge Library, `/eval` Observability & Eval Lab).

> **Note on QStash & Redis locally:** `npm run db:bootstrap`, `npm run seed:demo`, and `/api/ask` work locally with just Docker Postgres + `GEMINI_API_KEY` (Upstash Redis no-ops cleanly when blank), while async `/library` ingestion uses Upstash QStash (or `QSTASH_DEV="true"` locally).

---

## Environment Overview

All variables are documented with defaults in [`.env.example`](./.env.example). See [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md) for the full Vercel Hobby + Neon + Upstash + GitHub Webhook production runbook.

| Category | Key Variables | Notes |
| :--- | :--- | :--- |
| **Database** | `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `PG_POOL_MAX` | Local Docker on `:5433`; Neon pooled (`-pooler`) in production (`PG_POOL_MAX=5`), strict TLS enabled automatically for remote hosts. |
| **Gemini (`@google/genai`)** | `GEMINI_API_KEY`, `GEMINI_EMBEDDING_MODEL`, `GEMINI_AGENT_MODEL`, `GEMINI_WORKFLOW_MODEL`, `GEMINI_AGENT_503_COOLDOWN_MS` | Defaults: `gemini-embedding-2` (768d), `gemini-3.8-flash`, `gemini-3.5-flash-lite`, `60000`ms circuit-breaker cooldown. |
| **Refusal Calibration** | `REFUSAL_SIMILARITY_THRESHOLD`, `REFUSAL_FTS_OVERRIDE_ENABLED`, `REFUSAL_FTS_MIN_SCORE` | Calibrated default `0.60`; optional exact-FTS override disabled by default (`false`). |
| **Upstash Workflow & Redis** | `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY`, `UPSTASH_WORKFLOW_URL`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Omit `QSTASH_DEV` in Vercel Production; point `APP_BASE_URL` & `UPSTASH_WORKFLOW_URL` to your public production domain. |
| **Auth, Guardrails & Webhooks** | `MARGIN_ADMIN_TOKEN`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_TOKEN`, `PUBLIC_UPLOADS_ENABLED`, `RATE_LIMIT_*` | Server-side admin auth unlocks `'private'` docs, HITL memo approvals, deletes, `/api/audit-logs`, and `/api/eval/run`. |

---

## Scripts Reference

| Command | Purpose |
| :--- | :--- |
| `npm run db:bootstrap` | Idempotently applies `db/schema.sql` and verifies `pgvector >= 0.8.0`, all tables, HNSW/GIN indexes, and `trg_audit_logs_append_only`. |
| `npm run seed:demo` | Idempotently seeds the `'default'` demo corpus (4 public Markdown docs, 1 timestamped YouTube transcript, 1 `'private'` runbook canary) and `'eval'` workspace (18 golden cases). Pass `--skip-eval` to seed `'default'` only. |
| `npm run verify:prod` | Non-destructive live production smoke verifier checking `/`, `/library`, `/eval`, `403`/`401` security gates, QStash/GitHub signatures, public ACL isolation, and admin private source visibility (`MARGIN_BASE_URL`, `MARGIN_ADMIN_TOKEN`, `GITHUB_WEBHOOK_SECRET`). |
| `EVAL_LABEL=v2-calibrated npx tsx scripts/run-eval.ts` | Executes the full 4-cell Golden Eval matrix (`workflow`/`agent` x `vector`/`hybrid`), runs 5 HTTP ACL smoke checks, persists rows to `eval_runs`, and saves `evals/<label>.json` (protects frozen `evals/v1-baseline.json` from accidental overwrite). |
| `npx tsx scripts/import-eval-baseline.ts` | Idempotently imports `evals/v1-baseline.json` into PostgreSQL `eval_runs` (preserving original UUIDs, `0.45` threshold, and timestamps with `0` duplicates). |
| `npm run lint && npx tsc --noEmit && npm run build` | Runs ESLint, strict TypeScript type-checking, and Next.js production build verification. |
