import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { query } from "@/lib/db";
import { handleRouteError } from "@/lib/http";
import type { AccessLevel, RetrievalMode } from "@/lib/retrieval";

const listTracesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  execution_mode: z.enum(["workflow", "agent"]).optional(),
  retrieval_mode: z.enum(["hybrid", "vector", "fts"]).optional(),
});

interface TraceRow {
  id: string;
  workspace_id: string;
  access_level: AccessLevel;
  query_text: string;
  execution_mode: "workflow" | "agent";
  retrieval_mode: RetrievalMode;
  model: string | null;
  fallback_used: boolean;
  step_count: number;
  tool_calls_count: number;
  top_similarity: number | null;
  refused: boolean;
  cache_hit: boolean;
  embedding_ms: number;
  retrieval_ms: number;
  ttft_ms: number | null;
  total_ms: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: string;
  created_at: string;
}

interface KpiAggregateRow {
  total_queries: string;
  p50_ms: string | null;
  p95_ms: string | null;
  refusal_rate: string | null;
  cache_hit_rate: string | null;
  avg_cost_usd: string | null;
  fallback_count: string;
}

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const auth = resolveAuthContext(request);
    const { searchParams } = new URL(request.url);

    const parsed = listTracesQuerySchema.parse({
      limit: searchParams.get("limit") ?? undefined,
      execution_mode: searchParams.get("execution_mode") ?? undefined,
      retrieval_mode: searchParams.get("retrieval_mode") ?? undefined,
    });

    const filterParams: unknown[] = [auth.workspaceId, [...auth.allowedAccessLevels]];
    const conditions: string[] = [
      "workspace_id = $1",
      "access_level = ANY($2::text[])",
    ];

    if (parsed.execution_mode) {
      filterParams.push(parsed.execution_mode);
      conditions.push(`execution_mode = $${filterParams.length}`);
    }

    if (parsed.retrieval_mode) {
      filterParams.push(parsed.retrieval_mode);
      conditions.push(`retrieval_mode = $${filterParams.length}`);
    }

    const whereClause = conditions.join(" AND ");

    const [kpiRes, listRes] = await Promise.all([
      query<KpiAggregateRow>(
        `
          SELECT
            COUNT(*)::text AS total_queries,
            PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY total_ms)::text AS p50_ms,
            PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY total_ms)::text AS p95_ms,
            AVG(CASE WHEN refused THEN 1.0 ELSE 0.0 END)::text AS refusal_rate,
            AVG(CASE WHEN cache_hit THEN 1.0 ELSE 0.0 END)::text AS cache_hit_rate,
            AVG(cost_usd)::text AS avg_cost_usd,
            COUNT(*) FILTER (WHERE fallback_used)::text AS fallback_count
          FROM query_traces
          WHERE ${whereClause}
        `,
        filterParams,
      ),
      query<TraceRow>(
        `
          SELECT
            id, workspace_id, access_level, query_text, execution_mode, retrieval_mode,
            model, fallback_used, step_count, tool_calls_count, top_similarity,
            refused, cache_hit, embedding_ms, retrieval_ms, ttft_ms, total_ms,
            input_tokens, output_tokens, cost_usd, created_at
          FROM query_traces
          WHERE ${whereClause}
          ORDER BY created_at DESC
          LIMIT $${filterParams.length + 1}
        `,
        [...filterParams, parsed.limit],
      ),
    ]);

    const agg = kpiRes.rows[0];
    const totalQueries = Number(agg?.total_queries ?? 0);
    const avgCostUsd = Number(agg?.avg_cost_usd ?? 0);

    return NextResponse.json({
      workspaceId: auth.workspaceId,
      allowedAccessLevels: auth.allowedAccessLevels,
      kpis: {
        totalQueries,
        p50Ms: agg?.p50_ms !== null && agg?.p50_ms !== undefined ? Math.round(Number(agg.p50_ms)) : 0,
        p95Ms: agg?.p95_ms !== null && agg?.p95_ms !== undefined ? Math.round(Number(agg.p95_ms)) : 0,
        refusalRate:
          agg?.refusal_rate !== null && agg?.refusal_rate !== undefined
            ? Number(Number(agg.refusal_rate).toFixed(4))
            : 0,
        cacheHitRate:
          agg?.cache_hit_rate !== null && agg?.cache_hit_rate !== undefined
            ? Number(Number(agg.cache_hit_rate).toFixed(4))
            : 0,
        costPer1kUsd: Number((avgCostUsd * 1000).toFixed(4)),
        fallbackCount: Number(agg?.fallback_count ?? 0),
      },
      traces: listRes.rows.map((row) => ({
        ...row,
        cost_usd: Number(row.cost_usd),
        top_similarity: row.top_similarity !== null ? Number(row.top_similarity) : null,
      })),
    });
  } catch (error) {
    return handleRouteError(error, "GET /api/traces");
  }
}
