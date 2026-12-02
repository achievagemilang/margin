import { EMBEDDING_DIMENSIONS } from "./ai";
import { query, withTransaction } from "./db";

export type AccessLevel = "public" | "private";
export type RetrievalMode = "hybrid" | "vector" | "fts";
export type SourceType = "markdown" | "pdf" | "youtube" | "github";

export interface RetrievalAuthContext {
  workspaceId: string;
  allowedAccessLevels: readonly AccessLevel[];
}

export interface RetrievedChunk {
  id: string;
  sourceId: string;
  sourceTitle: string;
  sourceType: SourceType;
  sourceUrl: string | null;
  workspaceId: string;
  accessLevel: AccessLevel;
  chunkIndex: number;
  locator: string;
  content: string;
  metadata: Record<string, unknown>;
  cosineSimilarity: number;
  ftsScore: number;
  rrfScore: number;
}

export interface RefusalDecision {
  shouldRefuse: boolean;
  topSimilarity: number;
  topFtsScore: number;
  threshold: number;
  ftsOverrideUsed: boolean;
  reason: string | null;
}

export interface HybridSearchParams extends RetrievalAuthContext {
  queryText: string;
  queryEmbedding: readonly number[];
  sourceType?: SourceType;
  limit?: number;
  candidatePool?: number;
}

export interface VectorSearchParams extends RetrievalAuthContext {
  queryEmbedding: readonly number[];
  sourceType?: SourceType;
  limit?: number;
}

export interface FtsSearchParams extends RetrievalAuthContext {
  queryText: string;
  queryEmbedding?: readonly number[];
  sourceType?: SourceType;
  limit?: number;
}

export interface AdjacentChunksParams extends RetrievalAuthContext {
  sourceId: string;
  chunkIndex: number;
  window?: number;
}

interface RawChunkRow {
  id: string;
  source_id: string;
  source_title: string;
  source_type: SourceType;
  source_url: string | null;
  workspace_id: string;
  access_level: AccessLevel;
  chunk_index: number;
  locator: string;
  content: string;
  metadata: Record<string, unknown> | null;
  cosine_similarity: number | string;
  fts_score: number | string;
  rrf_score: number | string;
}

const VALID_ACCESS_LEVELS = new Set<string>(["public", "private"]);
const VALID_SOURCE_TYPES = new Set<string>(["markdown", "pdf", "youtube", "github"]);
export const DEFAULT_REFUSAL_SIMILARITY_THRESHOLD = 0.6;
const DEFAULT_REFUSAL_FTS_MIN_SCORE = 0.25;
const FTS_OVERRIDE_COSINE_FLOOR = 0.3;

/**
 * Returns the active pre-LLM refusal cosine similarity floor, giving top priority
 * to `process.env.REFUSAL_SIMILARITY_THRESHOLD` and falling back to the Day-6
 * empirically calibrated default (`0.60`).
 */
export function getRefusalSimilarityThreshold(): number {
  const raw = process.env.REFUSAL_SIMILARITY_THRESHOLD?.trim();
  if (!raw) {
    return DEFAULT_REFUSAL_SIMILARITY_THRESHOLD;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : DEFAULT_REFUSAL_SIMILARITY_THRESHOLD;
}

/**
 * Resolves a caller's server-side access level into an explicit, non-empty list
 * of allowed chunk access levels for SQL `access_level = ANY($n::text[])` filtering.
 */
export function resolveAllowedAccessLevels(accessLevel: AccessLevel): AccessLevel[] {
  if (accessLevel === "private") {
    return ["public", "private"];
  }
  return ["public"];
}

function assertValidAuthContext(ctx: RetrievalAuthContext): {
  workspaceId: string;
  allowedAccessLevels: AccessLevel[];
} {
  const workspaceId = ctx.workspaceId.trim();
  if (!workspaceId) {
    throw new Error("Permission isolation violation: workspaceId must be non-empty.");
  }

  const deduped = Array.from(new Set(ctx.allowedAccessLevels)).filter((lvl): lvl is AccessLevel =>
    VALID_ACCESS_LEVELS.has(lvl),
  );

  if (deduped.length === 0) {
    throw new Error("Permission isolation violation: allowedAccessLevels must be non-empty (fail closed).");
  }

  return { workspaceId, allowedAccessLevels: deduped };
}

function assertOptionalSourceType(sourceType?: SourceType): SourceType | null {
  if (sourceType === undefined) {
    return null;
  }
  if (!VALID_SOURCE_TYPES.has(sourceType)) {
    throw new Error(`Invalid sourceType filter: ${String(sourceType)}`);
  }
  return sourceType;
}

export function toPgVectorLiteral(embedding: readonly number[]): string {
  if (embedding.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Expected ${EMBEDDING_DIMENSIONS}-dim query embedding, received ${embedding.length}.`,
    );
  }
  for (let i = 0; i < embedding.length; i += 1) {
    if (!Number.isFinite(embedding[i])) {
      throw new Error(`Query embedding contains non-finite value at index ${i}.`);
    }
  }
  return `[${embedding.join(",")}]`;
}

function mapRow(row: RawChunkRow): RetrievedChunk {
  return {
    id: row.id,
    sourceId: row.source_id,
    sourceTitle: row.source_title,
    sourceType: row.source_type,
    sourceUrl: row.source_url,
    workspaceId: row.workspace_id,
    accessLevel: row.access_level,
    chunkIndex: Number(row.chunk_index),
    locator: row.locator,
    content: row.content,
    metadata: row.metadata && typeof row.metadata === "object" ? row.metadata : {},
    cosineSimilarity: Number(row.cosine_similarity),
    ftsScore: Number(row.fts_score),
    rrfScore: Number(row.rrf_score),
  };
}

/**
 * Pre-LLM Refusal Gate (per SPECS.md):
 * - Allows generation when top cosine similarity >= REFUSAL_SIMILARITY_THRESHOLD (default 0.60, calibrated Day 6).
 * - Optional exact-FTS override (REFUSAL_FTS_OVERRIDE_ENABLED=false by default) requires
 *   BOTH fts_score >= REFUSAL_FTS_MIN_SCORE (default 0.25) AND cosine_similarity >= 0.30.
 */
export function evaluateRefusalGate(chunks: readonly RetrievedChunk[]): RefusalDecision {
  const effectiveThreshold = getRefusalSimilarityThreshold();

  const ftsOverrideEnabled =
    (process.env.REFUSAL_FTS_OVERRIDE_ENABLED ?? "false").toLowerCase() === "true";
  const ftsMinRaw = Number(process.env.REFUSAL_FTS_MIN_SCORE ?? DEFAULT_REFUSAL_FTS_MIN_SCORE);
  const ftsMinScore = Number.isFinite(ftsMinRaw) ? ftsMinRaw : DEFAULT_REFUSAL_FTS_MIN_SCORE;

  if (chunks.length === 0) {
    return {
      shouldRefuse: true,
      topSimilarity: 0,
      topFtsScore: 0,
      threshold: effectiveThreshold,
      ftsOverrideUsed: false,
      reason: "No accessible chunks matched the query in this workspace.",
    };
  }

  let topSimilarity = -Infinity;
  let topFtsScore = 0;
  let qualifiedFtsOverride = false;

  for (const chunk of chunks) {
    if (chunk.cosineSimilarity > topSimilarity) {
      topSimilarity = chunk.cosineSimilarity;
    }
    if (chunk.ftsScore > topFtsScore) {
      topFtsScore = chunk.ftsScore;
    }
    if (
      ftsOverrideEnabled &&
      chunk.ftsScore >= ftsMinScore &&
      chunk.cosineSimilarity >= FTS_OVERRIDE_COSINE_FLOOR
    ) {
      qualifiedFtsOverride = true;
    }
  }

  if (topSimilarity >= effectiveThreshold) {
    return {
      shouldRefuse: false,
      topSimilarity,
      topFtsScore,
      threshold: effectiveThreshold,
      ftsOverrideUsed: false,
      reason: null,
    };
  }

  if (qualifiedFtsOverride) {
    return {
      shouldRefuse: false,
      topSimilarity,
      topFtsScore,
      threshold: effectiveThreshold,
      ftsOverrideUsed: true,
      reason: null,
    };
  }

  return {
    shouldRefuse: true,
    topSimilarity,
    topFtsScore,
    threshold: effectiveThreshold,
    ftsOverrideUsed: false,
    reason: `Top cosine similarity (${topSimilarity.toFixed(4)}) is below refusal threshold (${effectiveThreshold.toFixed(2)}).`,
  };
}

/**
 * Hybrid vector + FTS retrieval with pre-ranking SQL ACL filtering in BOTH CTEs,
 * pgvector 0.8+ `hnsw.iterative_scan = 'relaxed_order'`, RRF (k = 60), deterministic
 * tie-breaking (`rrf_score DESC, cosine_similarity DESC, id ASC`), and true
 * outer-query `1 - (c.embedding <=> $1::vector(768))` cosine similarity for every returned row.
 */
export async function hybridSearch(params: HybridSearchParams): Promise<RetrievedChunk[]> {
  const { workspaceId, allowedAccessLevels } = assertValidAuthContext(params);
  const sourceType = assertOptionalSourceType(params.sourceType);
  const vectorLiteral = toPgVectorLiteral(params.queryEmbedding);
  const limit = Math.max(1, Math.min(50, Math.floor(params.limit ?? 5)));
  const candidatePool = Math.max(limit, Math.min(40, Math.floor(params.candidatePool ?? 20)));

  return withTransaction(
    async (client) => {
      await client.query("SET LOCAL hnsw.iterative_scan = 'relaxed_order'");

      const sourceFilterClause = sourceType
        ? `AND EXISTS (
              SELECT 1
              FROM sources s_filter
              WHERE s_filter.id = c.source_id
                AND s_filter.workspace_id = $3
                AND s_filter.access_level = ANY($4::text[])
                AND s_filter.source_type = $7
            )`
        : "";

      const sql = `
        WITH fts_query AS (
          SELECT NULLIF(replace(plainto_tsquery('english', $2)::text, ' & ', ' | '), '')::tsquery AS q
        ),
        vector_candidates AS (
          SELECT
            c.id,
            ROW_NUMBER() OVER (ORDER BY c.embedding <=> $1::vector(768) ASC, c.id ASC) AS v_rank
          FROM chunks c
          WHERE c.workspace_id = $3
            AND c.access_level = ANY($4::text[])
            ${sourceFilterClause}
          ORDER BY c.embedding <=> $1::vector(768) ASC, c.id ASC
          LIMIT $5
        ),
        fts_candidates AS (
          SELECT
            c.id,
            ts_rank_cd(c.fts, fq.q) AS fts_score,
            ROW_NUMBER() OVER (
              ORDER BY ts_rank_cd(c.fts, fq.q) DESC, c.id ASC
            ) AS f_rank
          FROM chunks c
          CROSS JOIN fts_query fq
          WHERE fq.q IS NOT NULL
            AND c.workspace_id = $3
            AND c.access_level = ANY($4::text[])
            AND c.fts @@ fq.q
            ${sourceFilterClause}
          ORDER BY fts_score DESC, c.id ASC
          LIMIT $5
        ),
        fused AS (
          SELECT
            COALESCE(v.id, f.id) AS id,
            COALESCE(f.fts_score, 0.0) AS fts_score,
            (
              COALESCE(1.0 / (60.0 + v.v_rank), 0.0) +
              COALESCE(1.0 / (60.0 + f.f_rank), 0.0)
            ) AS rrf_score
          FROM vector_candidates v
          FULL OUTER JOIN fts_candidates f ON v.id = f.id
        )
        SELECT
          c.id,
          c.source_id,
          s.title AS source_title,
          s.source_type,
          s.source_url,
          c.workspace_id,
          c.access_level,
          c.chunk_index,
          c.locator,
          c.content,
          c.metadata,
          (1.0 - (c.embedding <=> $1::vector(768))) AS cosine_similarity,
          fused.fts_score,
          fused.rrf_score
        FROM fused
        INNER JOIN chunks c ON c.id = fused.id
        INNER JOIN sources s ON s.id = c.source_id
        WHERE c.workspace_id = $3
          AND c.access_level = ANY($4::text[])
          AND s.workspace_id = $3
          AND s.access_level = ANY($4::text[])
        ORDER BY fused.rrf_score DESC, cosine_similarity DESC, c.id ASC
        LIMIT $6
      `;

      const queryParams: unknown[] = [
        vectorLiteral,
        params.queryText,
        workspaceId,
        allowedAccessLevels,
        candidatePool,
        limit,
      ];
      if (sourceType) {
        queryParams.push(sourceType);
      }

      const result = await client.query<RawChunkRow>(sql, queryParams);
      return result.rows.map(mapRow);
    },
    { readOnly: true },
  );
}

/**
 * Pure pgvector cosine similarity search with pre-ranking SQL ACL filtering
 * and `SET LOCAL hnsw.iterative_scan = 'relaxed_order'`.
 */
export async function vectorSearch(params: VectorSearchParams): Promise<RetrievedChunk[]> {
  const { workspaceId, allowedAccessLevels } = assertValidAuthContext(params);
  const sourceType = assertOptionalSourceType(params.sourceType);
  const vectorLiteral = toPgVectorLiteral(params.queryEmbedding);
  const limit = Math.max(1, Math.min(50, Math.floor(params.limit ?? 5)));

  return withTransaction(
    async (client) => {
      await client.query("SET LOCAL hnsw.iterative_scan = 'relaxed_order'");

      const sourceFilterClause = sourceType
        ? `AND EXISTS (
              SELECT 1
              FROM sources s_filter
              WHERE s_filter.id = c.source_id
                AND s_filter.workspace_id = $2
                AND s_filter.access_level = ANY($3::text[])
                AND s_filter.source_type = $5
            )`
        : "";

      const sql = `
        WITH ranked AS (
          SELECT
            c.id,
            c.source_id,
            c.workspace_id,
            c.access_level,
            c.chunk_index,
            c.locator,
            c.content,
            c.metadata,
            (1.0 - (c.embedding <=> $1::vector(768))) AS cosine_similarity,
            ROW_NUMBER() OVER (ORDER BY c.embedding <=> $1::vector(768) ASC, c.id ASC) AS v_rank
          FROM chunks c
          WHERE c.workspace_id = $2
            AND c.access_level = ANY($3::text[])
            ${sourceFilterClause}
          ORDER BY c.embedding <=> $1::vector(768) ASC, c.id ASC
          LIMIT $4
        )
        SELECT
          r.id,
          r.source_id,
          s.title AS source_title,
          s.source_type,
          s.source_url,
          r.workspace_id,
          r.access_level,
          r.chunk_index,
          r.locator,
          r.content,
          r.metadata,
          r.cosine_similarity,
          0.0 AS fts_score,
          (1.0 / (60.0 + r.v_rank)) AS rrf_score
        FROM ranked r
        INNER JOIN sources s ON s.id = r.source_id
        WHERE s.workspace_id = $2
          AND s.access_level = ANY($3::text[])
        ORDER BY r.cosine_similarity DESC, r.id ASC
      `;

      const queryParams: unknown[] = [vectorLiteral, workspaceId, allowedAccessLevels, limit];
      if (sourceType) {
        queryParams.push(sourceType);
      }

      const result = await client.query<RawChunkRow>(sql, queryParams);
      return result.rows.map(mapRow);
    },
    { readOnly: true },
  );
}

/**
 * Pure PostgreSQL full-text search using OR-lexeme `plainto_tsquery('english', $1)`
 * with pre-ranking SQL ACL filtering.
 * When `queryEmbedding` is supplied, computes true cosine similarity on matched FTS rows
 * so the Pre-LLM refusal gate applies uniformly across hybrid, vector, and fts modes.
 */
export async function ftsSearch(params: FtsSearchParams): Promise<RetrievedChunk[]> {
  const { workspaceId, allowedAccessLevels } = assertValidAuthContext(params);
  const sourceType = assertOptionalSourceType(params.sourceType);
  const limit = Math.max(1, Math.min(50, Math.floor(params.limit ?? 5)));
  const vectorLiteral = params.queryEmbedding ? toPgVectorLiteral(params.queryEmbedding) : null;

  const queryParams: unknown[] = [params.queryText, workspaceId, allowedAccessLevels, limit];

  let vectorParamPlaceholder: string | null = null;
  if (vectorLiteral) {
    queryParams.push(vectorLiteral);
    vectorParamPlaceholder = `$${queryParams.length}::vector(768)`;
  }

  let sourceFilterClause = "";
  if (sourceType) {
    queryParams.push(sourceType);
    sourceFilterClause = `AND EXISTS (
      SELECT 1
      FROM sources s_filter
      WHERE s_filter.id = c.source_id
        AND s_filter.workspace_id = $2
        AND s_filter.access_level = ANY($3::text[])
        AND s_filter.source_type = $${queryParams.length}
    )`;
  }

  const cosineExpr = vectorParamPlaceholder
    ? `(1.0 - (c.embedding <=> ${vectorParamPlaceholder}))`
    : "0.0";

  const sql = `
    WITH fts_query AS (
      SELECT NULLIF(replace(plainto_tsquery('english', $1)::text, ' & ', ' | '), '')::tsquery AS q
    ),
    ranked AS (
      SELECT
        c.id,
        c.source_id,
        c.workspace_id,
        c.access_level,
        c.chunk_index,
        c.locator,
        c.content,
        c.metadata,
        ${cosineExpr} AS cosine_similarity,
        ts_rank_cd(c.fts, fq.q) AS fts_score,
        ROW_NUMBER() OVER (
          ORDER BY ts_rank_cd(c.fts, fq.q) DESC, c.id ASC
        ) AS f_rank
      FROM chunks c
      CROSS JOIN fts_query fq
      WHERE fq.q IS NOT NULL
        AND c.workspace_id = $2
        AND c.access_level = ANY($3::text[])
        AND c.fts @@ fq.q
        ${sourceFilterClause}
      ORDER BY fts_score DESC, c.id ASC
      LIMIT $4
    )
    SELECT
      r.id,
      r.source_id,
      s.title AS source_title,
      s.source_type,
      s.source_url,
      r.workspace_id,
      r.access_level,
      r.chunk_index,
      r.locator,
      r.content,
      r.metadata,
      r.cosine_similarity,
      r.fts_score,
      (1.0 / (60.0 + r.f_rank)) AS rrf_score
    FROM ranked r
    INNER JOIN sources s ON s.id = r.source_id
    WHERE s.workspace_id = $2
      AND s.access_level = ANY($3::text[])
    ORDER BY r.fts_score DESC, r.cosine_similarity DESC, r.id ASC
  `;

  const result = await query<RawChunkRow>(sql, queryParams);
  return result.rows.map(mapRow);
}

/**
 * Fetches neighboring chunks (e.g., chunkIndex - 1, chunkIndex + 1) from the same source,
 * strictly scoped to the caller's `(workspace_id, allowedAccessLevels)` in SQL.
 */
export async function getAdjacentChunks(params: AdjacentChunksParams): Promise<RetrievedChunk[]> {
  const { workspaceId, allowedAccessLevels } = assertValidAuthContext(params);
  const sourceId = params.sourceId.trim();
  if (!sourceId) {
    throw new Error("sourceId must be non-empty.");
  }

  const chunkIndex = Math.floor(params.chunkIndex);
  if (!Number.isFinite(chunkIndex) || chunkIndex < 0) {
    throw new Error("chunkIndex must be a non-negative integer.");
  }

  const windowSize = Math.max(1, Math.min(3, Math.floor(params.window ?? 1)));
  const minIndex = Math.max(0, chunkIndex - windowSize);
  const maxIndex = chunkIndex + windowSize;

  const sql = `
    SELECT
      c.id,
      c.source_id,
      s.title AS source_title,
      s.source_type,
      s.source_url,
      c.workspace_id,
      c.access_level,
      c.chunk_index,
      c.locator,
      c.content,
      c.metadata,
      0.0 AS cosine_similarity,
      0.0 AS fts_score,
      0.0 AS rrf_score
    FROM chunks c
    INNER JOIN sources s ON s.id = c.source_id
    WHERE c.source_id = $1
      AND c.workspace_id = $2
      AND c.access_level = ANY($3::text[])
      AND s.workspace_id = $2
      AND s.access_level = ANY($3::text[])
      AND c.chunk_index BETWEEN $4 AND $5
      AND c.chunk_index <> $6
    ORDER BY c.chunk_index ASC, c.id ASC
  `;

  const result = await query<RawChunkRow>(sql, [
    sourceId,
    workspaceId,
    allowedAccessLevels,
    minIndex,
    maxIndex,
    chunkIndex,
  ]);

  return result.rows.map(mapRow);
}
