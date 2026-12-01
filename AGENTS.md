# Margin (Cited Second Brain — Agentic FDE Edition)

## Stack & Constraints
- **Framework:** Next.js App Router (`src/`), TypeScript (`strict: true`), Tailwind CSS, ESLint.
- **Database:** Raw parameterized `pg` SQL on PostgreSQL (`pgvector` 768-dim cosine HNSW + stored generated `tsvector` FTS). **NO ORMs** (no Prisma, no Drizzle).
- **AI SDK:** `@google/genai` only. **NO heavy agent frameworks** (no LangChain, CrewAI, etc.).
  - Embedding model: `gemini-embedding-2` (768 dims, overrideable via `GEMINI_EMBEDDING_MODEL`).
  - Agent mode LLM: `gemini-3.8-flash` (overrideable via `GEMINI_AGENT_MODEL`).
  - Fast workflow mode LLM: `gemini-3.5-flash-lite` (overrideable via `GEMINI_WORKFLOW_MODEL`).
- **Orchestration & Cache:** `@upstash/workflow`, `@upstash/redis`, `zod`, `unpdf`.

## Critical `@google/genai` SDK Rules
1. **Single-String Embeddings Only:** `gemini-embedding-2` aggregates arrays passed in `contents` into a single vector. **ALWAYS** embed chunks one string at a time per `embedContent` call with `outputDimensionality: 768`, `taskType: "RETRIEVAL_DOCUMENT"` for chunks, and `taskType: "RETRIEVAL_QUERY"` for user queries. Assert output length `=== 768`, L2-normalize defensively, and throw on zero-norm vectors.
2. **Gemini 3.8 Flash Parameters:** Never pass `temperature`, `top_p`, `top_k`, `candidate_count`, or presence/frequency penalty parameters to `gemini-3.8-flash`. Control reasoning depth strictly via `thinkingLevel` (`LOW` | `MEDIUM` | `HIGH` — never `MINIMAL` or `thinking_budget`).

## Non-Negotiable Engineering Invariants
1. **Strict Grounding & Pre-LLM Refusal:** Check top chunk `cosine_similarity` against the calibrated floor (`REFUSAL_SIMILARITY_THRESHOLD`, default `0.45`) before calling a generation model. Below threshold returns a deterministic refusal with zero generation tokens. Optional exact-FTS override (`REFUSAL_FTS_OVERRIDE_ENABLED`, default `false`) requires both `fts_score >= REFUSAL_FTS_MIN_SCORE` and `cosine_similarity >= 0.30`.
2. **SQL-Enforced Permission Isolation:** Resolve `workspace_id` and explicit non-empty `allowedAccessLevels: ('public' | 'private')[]` strictly from server auth context and inject them inside SQL `WHERE` clauses (`workspace_id = $n AND access_level = ANY($m::text[])`) BEFORE vector/FTS ranking, with `SET LOCAL hnsw.iterative_scan = 'relaxed_order'` in the query transaction. Fail closed on empty `allowedAccessLevels`. Never expose workspace or access filters as LLM tool arguments or rely on prompt instructions for access control.
3. **Bounded Agent Loop & HITL Writes:** Cap agent runs at `MAX_STEPS = 4`, enforce per-tool timeouts and duplicate-call detection, validate all tool arguments with `zod`, treat retrieved text as untrusted data inside an explicit prompt-injection boundary, and gate all write tools (e.g., `create_decision_memo`) behind an explicit `PENDING_APPROVAL` human review state.
4. **Append-Only Audit & Mandatory Observability:** Record every `/api/ask` run (workflow or agent, including cache hits and refusals) in `query_traces`, every tool execution in `agent_steps`, and every write approval/rejection in append-only `audit_logs` (never UPDATE or DELETE rows in `audit_logs`).
5. **Idempotent Ingestion & Webhooks:** Diff chunks by SHA-256 `(source_id, content_hash)` on re-upload (skip unchanged chunks with zero embedding calls); verify GitHub webhooks with constant-time HMAC-SHA256 (`crypto.timingSafeEqual`) and deduplicate via `webhook_deliveries`.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
