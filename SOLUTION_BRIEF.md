# SOLUTION_BRIEF.md — Margin (Cited Second Brain — Agentic FDE Edition)

## Executive Summary
**Margin** gives engineering and customer-deployment teams an auditable, strictly grounded AI knowledge assistant over internal Markdown runbooks, PDFs, GitHub repositories, and recorded briefings. Unlike generic chat wrappers that hallucinate answers or leak cross-tenant context, Margin enforces **database-level access isolation before ranking**, **zero-token pre-LLM refusals when evidence is insufficient**, **bounded 4-step agentic research**, and **human-in-the-loop approval** for every generated decision memo.

---

## Core Capabilities
- **Cited Hybrid Retrieval:** Combines `pgvector` 768-dim semantic search (`gemini-embedding-2`) and weighted PostgreSQL full-text search (`tsvector`) via Reciprocal Rank Fusion (`k = 60`), surfacing verifiable chunk citations and exact heading locators.
- **Dual Execution Modes:**
  - **Fast Workflow (`gemini-3.5-flash-lite`):** Low-latency single-pass grounded Q&A for lookups.
  - **Bounded Agent (`gemini-3.8-flash`):** Up to 4 tool steps with Zod-validated contracts, per-tool timeouts, and duplicate-call guards for multi-hop synthesis and drafting decision memos.
- **Durable, Idempotent Ingestion:** Checkpointed Upstash Workflows (<=10 chunks/step) with SHA-256 content diffing so re-syncing a repo only embeds changed chunks.
- **Full Auditability:** Every query (`query_traces`), agent tool call (`agent_steps`), and approval decision (append-only `audit_logs`) is persisted in PostgreSQL.

---

## Threat Model & Mitigations

| Threat | Attack Vector | Margin Defense | Verification |
| :--- | :--- | :--- | :--- |
| **Cross-Workspace / Private Data Leakage** | Prompt asks for another tenant's docs or private chunks as a public caller. | Server-side auth injects `workspace_id` and explicit `allowedAccessLevels` inside SQL `WHERE` clauses (`access_level = ANY($n::text[])`) *before* vector/FTS ranking, with fail-closed validation and `hnsw.iterative_scan = 'relaxed_order'`. Never exposed as LLM tool args. | `security_isolation` eval cases (must pass 100%) + `scripts/smoke-embed.ts`. |
| **Hallucinated / Uncited Claims** | Query covers topics absent from the workspace corpus. | Pre-LLM Refusal Gate checks true `cosine_similarity >= REFUSAL_SIMILARITY_THRESHOLD` (default `0.45`) before calling any generation model; returns deterministic refusal with `output_tokens = 0`. | `refusal` eval cases + `query_traces.refused` audit. |
| **Indirect Prompt Injection** | Malicious instructions hidden inside an ingested Markdown/PDF/GitHub chunk attempting to exfiltrate data or trigger writes. | Retrieved text is isolated inside untrusted-data delimiters; system prompt forbids following document instructions; write tools (`create_decision_memo`) only create `PENDING_APPROVAL` drafts requiring human review. | `prompt_injection` eval cases (must pass 100%). |
| **Runaway Agent Loops & Cost DoS** | Adversarial query forces infinite tool loops or slow tool hangs. | Hard `MAX_STEPS = 4` cap, per-tool timeout (`8s`), duplicate `(tool_name, args)` blocker, and Zod input size limits. | `agent_steps` status audit (`TIMEOUT`, `BLOCKED`). |
| **Forged or Replayed Webhooks** | Spoofed GitHub push payload or duplicate webhook delivery triggering re-indexing storms. | Constant-time HMAC-SHA256 (`crypto.timingSafeEqual`) verification over raw body + atomic `webhook_deliveries` deduplication + chunk SHA-256 diffing. | Webhook unit/integration tests. |
| **Audit Tampering** | Post-hoc modification or deletion of approval history. | PostgreSQL `BEFORE UPDATE OR DELETE` trigger enforces append-only immutability on `audit_logs`. | Schema trigger enforcement test. |

---

## Unit Economics & Cost Math (Template)

> Fill in live model pricing from your active Gemini billing tier and observed averages from `query_traces`.

### Assumptions (Illustrative Baseline — Update After Day-6 Evals)
- **Average Query Volume:** `10,000` queries / month (75% Fast Workflow, 20% Bounded Agent, 5% Pre-LLM Refusals / Cache Hits)
- **Average Tokens per Query:**
  - Fast Workflow (`gemini-3.5-flash-lite`): ~2,500 input tokens / ~350 output tokens
  - Bounded Agent (`gemini-3.8-flash`): ~6,500 input tokens / ~700 output tokens (avg 2.3 steps)
  - Pre-LLM Refusal / Redis Cache Hit: **0 generation tokens**
- **Ingestion Churn:** 500 documents/month; SHA-256 diffing skips ~85% of unchanged chunks on updates.

### Cost Formula per 1,000 Queries
```text
Cost_per_1K =
  (P_workflow * (Embed_cost + Workflow_gen_cost)) +
  (P_agent    * (Embed_cost + Agent_gen_cost)) +
  (P_refusal  * Embed_cost) +
  (P_cache    * $0.00)
```

| Workload Tier | Monthly Queries | Est. Embedding Cost | Est. Generation Cost | Est. Infra (Neon + Upstash) | Est. Total / 1K Queries |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Pilot (1 Team)** | 10,000 | _$TBD_ | _$TBD_ | _$TBD_ | _$TBD_ |
| **Growth (10 Teams)** | 100,000 | _$TBD_ | _$TBD_ | _$TBD_ | _$TBD_ |
| **Enterprise (100x)** | 1,000,000 | _$TBD_ | _$TBD_ | _$TBD_ | _$TBD_ |
