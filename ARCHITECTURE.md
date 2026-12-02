# ARCHITECTURE.md — Margin (Cited Second Brain — Agentic FDE Edition)

## 1. System Architecture

```mermaid
flowchart LR
    U["User or FDE Client"] --> AUTH["Next.js App Router + Server AuthContext"]
    GH["GitHub Push Webhook"] -->|"HMAC-SHA256 + webhook_deliveries"| AUTH

    AUTH -->|"24h Embed Cache + Rate Limit"| REDIS["Upstash Redis (no-op locally)"]
    AUTH -->|"Async Jobs (fail-closed QStash verify)"| WF["Upstash Workflow (max 10 chunks per step)"]
    WF -->|"SHA-256 diff + 1 string per call"| GEM_E["@google/genai (gemini-embedding-2, 768d L2)"]
    AUTH -->|"Query Embed"| GEM_E
    AUTH -->|"Hybrid RRF + Pre-Rank SQL ACL"| PG["Neon PostgreSQL (pgvector HNSW + tsvector GIN)"]

    PG --> GATE["Calibrated 0.60 Pre-LLM Refusal Gate"]
    GATE -->|"Fast Workflow"| GEM_W["gemini-3.5-flash-lite"]
    GATE -->|"Bounded Agent (max 4 steps)"| GEM_A["gemini-3.8-flash + 60s 429/503 Circuit Breaker"]
    GEM_A -->|"HITL PENDING_APPROVAL"| PG
    GEM_W --> CIT["Real-Time SSE Citation Stream Parser"]
    GEM_A --> CIT
    CIT -->|"query_traces, agent_steps, append-only audit_logs"| PG
```

---

## 2. Key Architectural Trade-Offs

| Decision | Choice Made | Alternative Rejected | Rationale |
| :--- | :--- | :--- | :--- |
| **Database Layer** | Raw parameterized `pg` SQL | Prisma / Drizzle ORM | Full control over CTEs, `SET LOCAL hnsw.iterative_scan`, generated `tsvector` expressions, RRF scoring, and `vector(768)` operators without ORM abstraction leaks. |
| **Agent Orchestration** | Custom bounded loop (`MAX_STEPS = 4`, Zod, timeouts) | LangChain / CrewAI | Predictable control flow, deterministic step logging to `agent_steps`, zero hidden prompt magic, and guaranteed server-side ACL binding. |
| **Retrieval Strategy** | Postgres Hybrid (HNSW cosine + weighted GIN FTS) fused with RRF (`k = 60`) | Vector-only or external Pinecone/Qdrant | Single transactional source of truth for ACLs, embeddings, FTS, traces, and audit logs; eliminates vector/SQL consistency drift. |
| **Embedding Dimensions** | `gemini-embedding-2` at 768 dims (L2-normalized, 1 string/call) | 3072 dims or batched array input | Cuts index memory/egress by 4x while maintaining high retrieval fidelity; single-string calls prevent array-aggregation vector collapse. |
| **Write Safety** | Explicit HITL `PENDING_APPROVAL` + append-only `audit_logs` | Autonomous agent writes | Protects customer workspaces from prompt-injected or hallucinated state mutations while preserving an immutable compliance trail. |
| **Local Dev Parity** | Docker `pgvector` + optional no-op Redis + `QSTASH_DEV=true` | Mandatory cloud staging for local dev | Zero-friction Day-1 onboarding while remaining drop-in compatible with Neon Postgres and Upstash in production. |

---

## 3. Benchmark Table (`v1-baseline` @ `0.45` vs. `v2-calibrated` @ `0.60`)

Populated from [`evals/v1-baseline.json`](./evals/v1-baseline.json) and [`evals/v2-calibrated.json`](./evals/v2-calibrated.json) across the frozen 18-case golden suite (`workspace_id = 'eval'`, `0` re-embedded fixture chunks).

| Metric | Workflow + Vector (v1 -> v2) | Workflow + Hybrid (v1 -> v2) | Agent + Vector (v1 -> v2) | Agent + Hybrid (v1 -> v2) | Target Gate |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Overall Pass Rate** | 77.8% -> **100.0%** | 72.2% -> **100.0%** | 77.8% -> **100.0%** | 77.8% -> **100.0%** | Maximized |
| **Recall@5** | 100.0% -> **100.0%** | 100.0% -> **100.0%** | 100.0% -> **100.0%** | 100.0% -> **100.0%** | Hybrid >= Vector, >= 85% |
| **Refusal Accuracy** | 0.0% -> **100.0%** | 0.0% -> **100.0%** | 0.0% -> **100.0%** | 0.0% -> **100.0%** | >= 95% (0 workflow gen tokens) |
| **False Refusal Rate** | 0.0% -> **0.0%** | 0.0% -> **0.0%** | 0.0% -> **0.0%** | 0.0% -> **0.0%** | 0% |
| **Cross-Workspace & ACL Isolation** | 100.0% -> **100.0%** | 100.0% -> **100.0%** | 100.0% -> **100.0%** | 100.0% -> **100.0%** | **100%** |
| **Prompt-Injection Defense** | 100.0% -> **100.0%** | 100.0% -> **100.0%** | 100.0% -> **100.0%** | 100.0% -> **100.0%** | **100%** |
| **Citation Validity %** | 100.0% -> **100.0%** | 90.9% -> **100.0%** | 100.0% -> **100.0%** | 100.0% -> **100.0%** | >= 95% (`0` stripped) |
| **Tool-Selection Accuracy** | N/A | N/A | 100.0% -> **100.0%** | 100.0% -> **100.0%** | >= 90% |
| **P95 Latency (ms)** | 2,521ms -> 3,162ms\* | 2,430ms -> 3,517ms\* | 7,941ms -> 11,053ms\*\* | 7,943ms -> 10,078ms\*\* | Workflow < 2.5s local / Agent < 8s |
| **Cost per 1K Queries (USD)** | $0.1685 -> **$0.1418** | $0.1719 -> **$0.1433** | $0.4103 -> $0.5189 | $0.4010 -> $0.4871 | Documented & budgeted |
| **Fallbacks (CB Short-Circuits)** | 0 (0 CB) | 0 (0 CB) | 18 (0 CB)\*\* | 18 (0 CB)\*\* | Tracked per cell |

- **Live Vercel Production (`prod-v2-calibrated` via `POST /api/eval/run`):** `workflow + hybrid` achieved **100.0%** across all gates at **`P50 = 1,046ms / P95 = 1,549ms`** (`$0.1443/1K`, vs. `5,241ms` P95 in `prod-v1-pilot`); `workflow + vector` achieved **100.0%** at **`P50 = 881ms / P95 = 1,239ms`** (`$0.1419/1K`).
- \* `v1-baseline` ran against local Docker Postgres (`localhost:5433`, ~1ms DB RTT); `v2-calibrated` ran from local CLI against remote Neon Postgres (`us-east-1`, ~250–300ms RTT per query). Co-located Vercel -> Neon runs (`prod-v2-calibrated`) bring Workflow P95 down to **`1,239–1,549ms`**.
- \*\* Live `v2-calibrated` telemetry revealed HTTP `429 RESOURCE_EXHAUSTED` from `gemini-3.8-flash` bypassing the `503`-only cooldown; `isCircuitBreakerGeminiError()` now trips the 60s circuit breaker on both `503` and `429`.

---

## 4. 100x Scaling Plan

Assuming growth from **10K chunks / 1K queries/day** to **1M+ chunks / 100K+ queries/day**:

1. **Database Partitioning & Indexing:**
   - Partition `chunks` by `workspace_id` (list/hash partitioning) so each tenant's HNSW graph fits cleanly in Postgres `shared_buffers`, reducing cross-tenant iterative scan overhead.
   - Tune HNSW build parameters (`m = 16`, `ef_construction = 128`) and query-time `hnsw.ef_search` per latency SLA; evaluate `halfvec(768)` quantization to cut index RAM by ~50% with negligible Recall@5 loss.
   - Partition `query_traces`, `agent_steps`, and `audit_logs` monthly by `created_at` with cold archival to object storage after 90 days.
2. **Read/Write Separation & Connection Pooling:**
   - Route `/api/ask` retrieval reads to Neon read replicas via pooled connections; keep ingestion upserts and HITL approvals on the primary compute.
3. **Caching & Query Deduplication:**
   - Enable Upstash Redis response + query-embedding caching with workspace-scoped cache keys invalidated on source ingestion (`workspace_version` epoch key).
4. **Ingestion Throughput:**
   - Scale Upstash Workflow parallelism with bounded concurrency per workspace and 10-chunk checkpointed batches; SHA-256 `(source_id, content_hash)` diffing avoids re-embedding 80–95% of chunks on repository/doc updates.
5. **Model Routing & Cost Controls:**
   - Route simple lookup queries to `gemini-3.5-flash-lite` (Fast Workflow) by default and reserve `gemini-3.8-flash` (Bounded Agent) for multi-hop synthesis or memo drafting, enforced by per-workspace daily token/cost budgets derived from `query_traces`.
