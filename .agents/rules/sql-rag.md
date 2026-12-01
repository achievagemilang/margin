---
trigger: glob
globs: "db/**/*.sql, src/lib/retrieval.ts, src/lib/db.ts"
---

# SQL & Hybrid RAG Retrieval Rules

1. **Parameterized SQL Only:** Always use positional placeholders (`$1`, `$2`, ...) via `pg` query parameters. Never interpolate user input, workspace IDs, access levels, or query strings into SQL text. Never introduce an ORM (Prisma, Drizzle, etc.).
2. **FTS Query Parsing:** Always parse free-text queries into OR-lexeme `tsquery` using `NULLIF(replace(plainto_tsquery('english', $2)::text, ' & ', ' | '), '')::tsquery` (via a CTE or lateral expression, guarding `IS NOT NULL`) so natural-language multi-word queries match chunks containing any subset of query lexemes while empty or stopword-only inputs safely resolve to `NULL` (never `to_tsquery`, which throws on malformed user punctuation/operators, and never default AND-based `websearch_to_tsquery` for natural-language questions).
3. **Permission Isolation Inside Every CTE (Pre-Ranking):**
   - Resolve `allowedAccessLevels: ('public' | 'private')[]` from server context and **fail closed** (return empty or throw before querying) if `workspaceId` is blank or `allowedAccessLevels.length === 0`.
   - Filter `workspace_id = $... AND access_level = ANY($...::text[])` inside **both** `vector_candidates` and `fts_candidates` CTEs *before* `ORDER BY ... LIMIT` and before Reciprocal Rank Fusion (RRF).
4. **Filtered HNSW Completeness:** Run vector and hybrid retrieval inside a read-only transaction with `SET LOCAL hnsw.iterative_scan = 'relaxed_order';` so post-index filtering on `(workspace_id, access_level)` never starves or under-returns top-K candidates.
5. **Reciprocal Rank Fusion (`k = 60`) & True Cosine Similarity:**
   - Fuse `vector_candidates` and `fts_candidates` with RRF (`COALESCE(1.0 / (60 + v.rank), 0.0) + COALESCE(1.0 / (60 + f.rank), 0.0) AS rrf_score`).
   - Always compute true `1 - (c.embedding <=> $1::vector) AS cosine_similarity` in the outer query against `chunks c` for **every** returned row (including FTS-only hits) and return `cosine_similarity`, `fts_score`, and `rrf_score` together so the Pre-LLM refusal gate operates on exact cosine similarity.
6. **Vector Serialization:** Format 768-dim `number[]` embeddings explicitly as pgvector literals (`[v1,v2,...]`) and cast with `$1::vector(768)` / `$1::vector`. Verify length `768` and finite numbers before querying.
7. **Append-Only Audit Integrity:** Never write `UPDATE` or `DELETE` statements targeting `audit_logs`.
