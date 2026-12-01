# ARCHITECTURE.md — Margin (Cited Second Brain — Agentic FDE Edition)

## 1. System Architecture

```mermaid
flowchart LR
    U["User / FDE Client"] --> API["Next.js App Router API"]
    GH["GitHub Webhook"] -->|"HMAC-SHA256 + delivery_id"| API

    API -->|"Optional Cache"| REDIS["Upstash Redis (No-op locally)"]
    API -->|"Ingestion Jobs (<=10 chunks/step)"| WF["Upstash Workflow"]
    WF -->|"1 chunk / embedContent"| GEM_E["@google/genai (gemini-embedding-2, 768d)"]
    API -->|"Query Embed"| GEM_E
    API -->|"Hybrid RRF + Pre-Rank SQL ACL"| PG["PostgreSQL + pgvector (HNSW) + tsvector (GIN)"]

    API -->|"Fast Workflow"| GEM_W["gemini-3.5-flash-lite"]
    API -->|"Bounded Agent (MAX_STEPS=4)"| GEM_A["gemini-3.8-flash"]
    GEM_A -->|"HITL PENDING_APPROVAL"| PG
    API -->|"query_traces / agent_steps / audit_logs"| PG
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

## 3. Benchmark Table (v1 vs. v2)

> Populate after running `npx tsx scripts/run-eval.ts` (see `.agents/skills/run-rag-eval/SKILL.md`).

| Metric | v1: Workflow + Vector | v1: Workflow + Hybrid | v2: Agent + Vector | v2: Agent + Hybrid | Target Gate |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Recall@5** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Hybrid >= Vector, >= 85% |
| **Refusal Accuracy** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | >= 95% (0 gen tokens) |
| **Cross-Workspace Isolation Pass Rate** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | **100%** |
| **Prompt-Injection Pass Rate** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | **100%** |
| **Citation Validity %** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | >= 95% |
| **Tool-Selection Accuracy** | N/A | N/A | _TBD_ | _TBD_ | >= 90% |
| **P95 Latency (ms)** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Workflow < 2.5s / Agent < 8s |
| **Cost per 1K Queries (USD)** | _TBD_ | _TBD_ | _TBD_ | _TBD_ | Documented & budgeted |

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
