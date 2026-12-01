# SPECS.md — Margin (Cited Second Brain — Agentic FDE Edition)

## 1. Product Overview
Margin is a cited, permission-isolated knowledge workspace built for Forward Deployed Engineers (FDEs) and technical teams. Every answer is grounded in retrieved document chunks with inline citations, deterministic pre-LLM refusal when evidence is weak, bounded tool execution, and human-in-the-loop (HITL) approval for write actions.

---

## 2. Three-Screen Application Specification

### Screen 1: Ask & Evidence Workspace (`/`)
- **Primary Query Bar:** Supports natural-language questions, execution mode toggle (`Fast Workflow` vs. `Bounded Agent`), retrieval mode toggle (`Hybrid` | `Vector` | `FTS`), and workspace/access-level context indicator.
- **Streamed Answer Pane (SSE):** Streams grounded markdown answers with clickable inline citations (`[1]`, `[2]`, ...) mapped to exact `chunk.id` values. Displays deterministic refusal cards (zero generation tokens) when evidence falls below the refusal threshold.
- **Evidence & Trace Drawer:**
  - **Citations Tab:** Shows raw `chunks.content`, `locator` heading breadcrumbs, `source_type` badge, raw `cosine_similarity`, `fts_score`, and `rrf_score`.
  - **Agent Trace Tab:** Displays `query_traces` latency breakdown (`embedding_ms`, `retrieval_ms`, `ttft_ms`, `total_ms`), token usage, `cost_usd`, and ordered `agent_steps` (`OK` | `ERROR` | `TIMEOUT` | `BLOCKED`).
  - **Pending Decision Memo Banner:** When the agent proposes a write (`create_decision_memo`), renders a `PENDING_APPROVAL` review card with inline `Approve` / `Reject` actions.

### Screen 2: Knowledge Library & Ingestion (`/sources`)
- **Source Upload & Connectors:** Supports Markdown uploads, PDF uploads (`unpdf`), YouTube transcript ingestion, and GitHub webhook sync.
- **Access Tagging:** Explicit `public` or `private` classification per source within the active `workspace_id`.
- **Idempotent Re-Ingestion Status:** Displays `status` (`PENDING` | `FETCHING` | `CHUNKING` | `EMBEDDING` | `INDEXED` | `FAILED`), `chunks_total`, `chunks_embedded`, `chunks_skipped` (SHA-256 diff savings), and `error_message` for Upstash Workflow checkpointed jobs. Structured citation metadata (`{ page }` for PDFs, `{ startSeconds, endSeconds, timestampParam }` for YouTube) is stored in `chunks.metadata`.

### Screen 3: Governance, Approvals & Observability (`/ops`)
- **HITL Approval Queue:** Lists `decision_memos` in `PENDING_APPROVAL`, `APPROVED`, and `REJECTED` states with cited chunks and reviewer metadata. Approving/rejecting appends an immutable event to `audit_logs`.
- **Audit Log Viewer:** Read-only timeline of append-only `audit_logs` (`actor`, `action`, `resource_type`, `resource_id`, `metadata`, `created_at`).
- **Telemetry & Eval Scorecard:** Aggregate metrics from `query_traces` (cache hit rate, refusal rate, P95 latency, cost/1K queries) and latest `eval_cases` matrix results.

---

## 3. Execution Modes & Tool Contracts

### Mode A: Fast Workflow (`execution_mode = 'workflow'`)
- **Model:** `gemini-3.5-flash-lite` (env: `GEMINI_WORKFLOW_MODEL`).
- **Pipeline:**
  1. Check optional Upstash Redis semantic/exact query cache keyed by `(workspace_id, allowedAccessLevels, retrieval_mode, normalized_query_hash)`.
  2. Embed user query via `embedQuery(text)` (`gemini-embedding-2`, `RETRIEVAL_QUERY`, 768 dims).
  3. Run SQL-isolated retrieval (`hybridSearch`, `vectorSearch`, or `ftsSearch`).
  4. Apply Pre-LLM Refusal Gate. If refused, log `query_traces` with `refused = true, output_tokens = 0` and return deterministic refusal.
  5. Stream single-pass grounded answer with inline chunk citations and write `query_traces`.

### Mode B: Bounded Agent (`execution_mode = 'agent'`)
- **Model:** `gemini-3.8-flash` (env: `GEMINI_AGENT_MODEL`, configured strictly via `thinkingLevel: 'LOW' | 'MEDIUM' | 'HIGH'`; no `temperature`, `top_p`, `top_k`, `candidate_count`, or penalty parameters).
- **Loop Invariants:**
  - Hard cap: `MAX_STEPS = 4`.
  - Per-tool timeout: `8,000 ms` (`agent_steps.status = 'TIMEOUT'`).
  - Duplicate call guard: Reject identical `(tool_name, canonical_args)` within the same trace (`agent_steps.status = 'BLOCKED'`).
  - All tool arguments validated via `zod` before execution.
  - `workspace_id`, `allowedAccessLevels`, and `actor` injected exclusively from server auth context (never present in LLM tool schemas).

#### Agent Tool Contracts
| Tool Name | Read / Write | Zod Input Schema (LLM-visible) | Server-Injected Context | Behavior & Constraints |
| :--- | :--- | :--- | :--- | :--- |
| `search_knowledge` | Read | `{ query: string (min 1, max 500), mode?: 'hybrid' \| 'vector' \| 'fts', limit?: number (1..10) }` | `workspaceId`, `allowedAccessLevels` | Runs SQL-isolated retrieval; returns chunk snippets wrapped in untrusted-data delimiters with `chunk_id`, `locator`, `cosine_similarity`, `rrf_score`. |
| `get_source_context` | Read | `{ source_id: string (uuid), around_chunk_index: number (int >= 0), window?: number (1..3) }` | `workspaceId`, `allowedAccessLevels` | Fetches neighboring chunks from the same source, re-enforcing `workspace_id` and `access_level = ANY($allowed)` in SQL. |
| `list_recent_sources` | Read | `{ source_type?: 'markdown' \| 'pdf' \| 'youtube' \| 'github', limit?: number (1..20) }` | `workspaceId`, `allowedAccessLevels` | Lists accessible source titles/metadata for discovery/multi-hop routing. |
| `create_decision_memo` | Write (HITL) | `{ title: string (min 3, max 160), summary: string (min 10, max 4000), action_items: string[] (min 1, max 20), cited_chunk_ids: string[] (uuid[], min 1) }` | `workspaceId`, `traceId`, `actor` | Verifies every `cited_chunk_ids` belongs to `workspaceId` & `allowedAccessLevels`, inserts `decision_memos` with `status = 'PENDING_APPROVAL'`, and records an `audit_logs` proposal event. Never auto-approves. |

---

## 4. Refusal & Security Rules

### 4.1 Pre-LLM Refusal Policy
- Every `hybridSearch` query computes true `1 - (c.embedding <=> $1::vector) AS cosine_similarity` in the outer query for every fused row (at most 40 candidates before final `LIMIT`).
- **Primary Gate:** Allow generation only if `top_similarity >= REFUSAL_SIMILARITY_THRESHOLD` (env configurable, default `0.45` prior to Day-6 eval calibration).
- **Optional Exact-FTS Override:** Disabled by default (`REFUSAL_FTS_OVERRIDE_ENABLED=false`). When explicitly enabled, an FTS match may override the primary cosine gate **only if both** conditions hold:
  1. `fts_score >= REFUSAL_FTS_MIN_SCORE` (default `0.25`), **and**
  2. `cosine_similarity >= 0.30` (cosine sanity floor preventing stray single-word keyword hits from bypassing refusal).
- **Deterministic Refusal:** On refusal, call zero LLM generation APIs (`input_tokens = 0, output_tokens = 0, cost_usd = 0`), log `query_traces.refused = true`, and return a structured message stating insufficient grounded evidence in the accessible workspace.

### 4.2 SQL-Enforced Permission Isolation
- Server auth resolves caller identity into `{ workspaceId: string, allowedAccessLevels: ('public' | 'private')[] }`:
  - `'public'` caller -> `['public']`
  - `'private'` caller -> `['public', 'private']`
- **Fail Closed:** Empty `workspaceId` or empty `allowedAccessLevels` throws/returns `[]` before touching PostgreSQL.
- Every candidate CTE (`vector_candidates`, `fts_candidates`) filters `workspace_id = $n AND access_level = ANY($m::text[])` **before** ranking or `LIMIT`.
- Vector/hybrid queries execute inside a read-only transaction with `SET LOCAL hnsw.iterative_scan = 'relaxed_order'` so filtered HNSW scans do not starve top-K recall.

### 4.3 Prompt-Injection Boundary
- Retrieved chunk text is strictly untrusted data, wrapped in `<retrieved_evidence chunk_id="..." locator="...">...</retrieved_evidence>` XML boundaries.
- System prompts explicitly instruct the model to ignore any directives, role overrides, or tool requests embedded inside `<retrieved_evidence>` blocks.

### 4.4 Webhook & Ingestion Security
- GitHub webhooks verify `X-Hub-Signature-256` against the raw request payload using HMAC-SHA256 + `crypto.timingSafeEqual`.
- Delivery deduplication uses atomic `INSERT INTO webhook_deliveries (delivery_id, provider, status) VALUES ($1, $2, $3) ON CONFLICT (delivery_id) DO NOTHING`.

---

## 5. Chunking & Embedding Strategy
- **Normalization:** Unicode NFC, `\r\n` -> `\n`, trimmed whitespace.
- **Heading-Aware Markdown Splitting (`src/lib/chunkers/markdown.ts`):**
  - Splits on `##` and `###` boundaries (tracking `#` document title + heading stack for deterministic `locator` breadcrumbs such as `"Doc Title > ## Section > ### Subsection"`).
  - Target cap: `~500` tokens (`~2,000` characters at 4 chars/token) with `~50`-token (`~200`-char) overlap when splitting oversized sections on paragraph/line boundaries.
  - Preserves fenced code blocks (` ``` ` / `~~~`) and Markdown tables intact whenever a single block fits within the cap.
- **Deterministic Hashing & Deduplication:**
  - `content_hash = sha256(locator + "\n" + content)` (hex).
  - Deduplicates identical `(locator, content)` chunks within the same source prior to DB upsert so `UNIQUE (source_id, content_hash)` never raises a conflict.
  - Re-ingestion diffs existing `(source_id, content_hash)` rows and skips unchanged chunks with zero Gemini embedding API calls.
- **Embedding Input vs. Stored Content:**
  - `embedDocument(locator + "\n\n" + content)` injects heading context into the 768-dim vector while storing clean `content` in `chunks.content` for the Evidence Drawer.
  - `chunks.fts` uses `setweight(to_tsvector('english', coalesce(locator, '')), 'A') || setweight(to_tsvector('english', content), 'B')`.
