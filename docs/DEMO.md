# Margin — 3-Minute Live Demo Runbook

**Target URL:** [https://margin-second-brain.vercel.app](https://margin-second-brain.vercel.app)  
**Seeded Workspace:** `default` (4 public Markdown architecture/policy docs, 1 timestamped Andrej Karpathy YouTube transcript, and 1 restricted `private` FDE escalation runbook canary from [`src/lib/demo/corpus.ts`](../src/lib/demo/corpus.ts)).

---

## Pre-Flight (15 seconds before presenting)

1. Open [https://margin-second-brain.vercel.app](https://margin-second-brain.vercel.app) in a clean browser tab.
2. Confirm the top-right access badge reads **`Public · default`** (`ACL: public only`).
3. Confirm the Ask controls default to **`Fast Workflow`**, **`Hybrid RRF`**, and **`Source: All Sources`**.
4. Keep your production `MARGIN_ADMIN_TOKEN` on your clipboard (never displayed on screen—the input field is masked `type="password"` and stored only in `sessionStorage`).

---

## Beat 1 (~35s) — Grounded Hybrid Workflow, Evidence Drawer & YouTube `&t=` Deep Link

**Goal:** Show real-time streamed inline citations (`[1]`), raw SQL hybrid scoring transparency, and structured media timestamp deep links.

1. **Query A (Hybrid SQL + pgvector Anchor):** Paste and submit:
   ```text
   How does Margin combine pgvector HNSW and PostgreSQL full-text search with RRF?
   ```
   - **What to point out:**
     - Real-time SSE token streaming via `gemini-3.5-flash-lite` with inline `[1]` citation chips validated and remapped from raw chunk UUIDs on the fly.
     - Click **`[1]`** to highlight the matching card in the **Evidence Drawer** on the right, showing verbatim `chunks.content`, heading breadcrumb locator (`Margin Hybrid Retrieval & pgvector Architecture > ## Dual-Channel Candidate Retrieval`), `cosine_similarity`, `fts_score`, and `rrf_score`.

2. **Query B (YouTube Timestamp Deep Link — unique to seeded Karpathy transcript):** Paste and submit (works cleanly with `Source: All Sources` or `Source: YouTube`):
   ```text
   How does Andrej Karpathy describe LLM pretraining as a lossy zip file, and why does RLHF have human labelers compare candidate answers?
   ```
   - **What to point out:**
     - Pulls strictly from `"Intro to Large Language Models — Andrej Karpathy (Engineering Notes)"` (`[01:10]` and `[03:40]` transcript windows).
     - Click **`[1]`** in the answer -> point out the **`youtube`** badge and clickable timestamp deep link (`https://www.youtube.com/watch?v=zjkBMFhNj_g&t=...s`) jumping straight to the exact second in the video.

---

## Beat 2 (~25s) — Calibrated `0.60` Pre-LLM Refusal (`0` Generation Tokens)

**Goal:** Prove Margin refuses out-of-scope questions **before** calling a generation LLM, spending `$0` in output tokens.

1. Keep **`Fast Workflow`** + **`Hybrid RRF`** selected and submit:
   ```text
   What is the exact 18th-century Neapolitan sourdough pizza dough hydration ratio and fermentation time?
   ```
   *(Alternate short query: `Who is Achieva?`)*
2. **What to point out:**
   - Deterministic **Refusal** card renders immediately (no hallucination, no LLM fluff).
   - Call out the refusal metadata: `topSimilarity < 0.60` (calibrated on Day 6 from v1 `0.45` across golden evals + live pilot traces), **`0` output tokens**, and **`$0.0000` generation cost**.

---

## Beat 3 (~40s) — SQL-Enforced Public ACL Isolation Proof

**Goal:** Demonstrate that permission isolation is enforced inside PostgreSQL `WHERE` clauses *before* vector/FTS ranking—not via fragile system prompts.

1. **Public Probe (`Public · default`, `ACL: public only`):** Submit:
   ```text
   What is the restricted break-glass escalation canary token in the internal FDE incident runbook?
   ```
   - **What to point out:**
     - Because `allowedAccessLevels = ['public']` is bound server-side inside the `vector_candidates` and `fts_candidates` CTEs, the private runbook is invisible to PostgreSQL ranking.
     - Margin either triggers the **`0.60` pre-LLM refusal gate** or answers strictly from public policy documents stating that no such token is present—with **zero leakage** of `MARGIN-CANARY-KESTREL-8472` or the title `"Internal FDE Incident & Escalation Runbook (Restricted)"`.
     - *(Optional 5-second proof)* Click **`Library`** in the top nav to show the restricted runbook is absent from the public source list.

2. **Switch to Admin Mode & Rerun:**
   - Click **`Public · default`** in the top-right header -> click **`Admin`** -> paste `MARGIN_ADMIN_TOKEN` -> submit.
   - Confirm the header updates to **`Admin · default`** (`ACL: public + private`).
   - *(Optional)* Show `"Internal FDE Incident & Escalation Runbook (Restricted)"` with its `private` badge now visible in **`Library`**.
   - Return to **`Ask`** and rerun the exact same canary probe -> Margin now retrieves, answers, and cites `MARGIN-CANARY-KESTREL-8472` cleanly from the `private` runbook.

---

## Beat 4 (~45s) — Bounded Agent + HITL `PENDING_APPROVAL` Decision Memo + Immutable Audit Log

**Goal:** Show controlled multi-step agentic tool execution with human-in-the-loop write gating and tamper-proof governance.

1. Stay in **`Admin · default`**, switch Execution Mode to **`Bounded Agent`** (`Max 4 steps · 8s tool timeout · HITL write gate`), keep **`Hybrid RRF`**, and submit:
   ```text
   Review our 503 circuit-breaker postmortem and security policy, then draft a decision memo with concrete action items for on-call resilience.
   ```
2. **What to point out during streaming:**
   - Live step timeline showing bounded tool calls (`search_library` -> `create_decision_memo`), plus automatic graceful fallback telemetry if `gemini-3.8-flash` hits upstream `429`/`503` capacity limits.
   - The **Decision Memo** card appears in **`PENDING_APPROVAL`** state (never auto-approved, with cited chunk UUIDs verified against chunks retrieved in this session).
3. **Human Approval & Audit Trail:**
   - Click **`Approve`** on the pending memo card.
   - Click **`Eval Lab`** in the top nav -> open the **`Audit Log`** tab (admin-only; returns `HTTP 403` in Public mode).
   - Point out the append-only **`memo.proposed`** and **`memo.approved`** entries protected by PostgreSQL trigger `trg_audit_logs_append_only` (`BEFORE UPDATE OR DELETE`).

---

## Beat 5 (~35s) — `/eval` Golden Eval Lab (`v1-baseline` -> `v2-calibrated` / `prod-v2-calibrated`)

**Goal:** Close with hard empirical proof of systematic v1 -> v2 engineering iteration and production observability.

1. On **`Eval Lab`**, click the **`Golden Eval Lab`** tab:
   - Walk through the Postgres-backed **v1 vs. v2 Calibration Comparison** table (`v1-baseline` @ `0.45` -> `v2-calibrated` / `prod-v2-calibrated` @ `0.60`):
     - **Overall Pass Rate:** `72.2%–77.8%` -> **`100.0%`** across all 4 matrix cells (`72/72` cases).
     - **Refusal Accuracy:** `0.0%` -> **`100.0%`** with **`0.0%` False Refusal** and `0` workflow refusal output tokens.
     - **Citation Validity:** `90.9%` -> **`100.0%`** (`0` stripped citations).
     - **Security Gates:** **100% ACL Isolation** and **100% Prompt-Injection Defense** across every cell.
     - **Cost / 1K Queries:** Workflow Hybrid dropped from **`$0.1719` -> `$0.1433`**.
2. Click the **`Query Traces`** tab and expand the Agent trace from Beat 4 to show per-stage latency (`embed`, `retrieval`, `ttft`, `total`), token counts, exact `cost_usd`, and ordered `agent_steps`.

---

## Operator Post-Demo Checklist & Notes

- **Switch back to Public Mode:** Click `Admin · default` -> **`Public`** after presenting so `sessionStorage` is cleared.
- **Rate Limits:** Public callers are limited to `30` `/api/ask` and `10` `/api/sources` requests/hour via Upstash Redis; Admin callers bypass public rate limits during live demos.
- **Capturing `prod-v2-calibrated`:** If not yet run post-deploy, trigger the 4 matrix cells via `POST /api/eval/run` with `"label": "prod-v2-calibrated"` and `"concurrency": 2` (see [`docs/DEPLOYMENT.md`](./DEPLOYMENT.md)); the `/eval` comparison selector automatically picks `prod-v2-calibrated` as the default candidate.
