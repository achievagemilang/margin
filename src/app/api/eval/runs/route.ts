import { NextResponse } from "next/server";
import { z } from "zod";

import type { ExecutionMode } from "@/lib/ask/sse";
import { resolveAuthContext } from "@/lib/auth";
import { query } from "@/lib/db";
import { EVAL_WORKSPACE_ID, type EvalCaseType } from "@/lib/eval/fixtures";
import type { EvalCaseGrade, EvalSliceMetrics, EvalSummaryMetrics } from "@/lib/eval/runner";
import { handleRouteError } from "@/lib/http";
import type { RetrievalMode } from "@/lib/retrieval";

const listEvalRunsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  label: z.string().trim().min(1).max(100).optional(),
});

interface EvalRunRow {
  id: string;
  workspace_id: string;
  label: string;
  execution_mode: ExecutionMode;
  retrieval_mode: RetrievalMode;
  refusal_threshold: number;
  total_cases: number;
  fallback_count: number;
  summary_metrics: EvalSummaryMetrics;
  slice_metrics: Record<EvalCaseType, EvalSliceMetrics>;
  case_results: EvalCaseGrade[];
  created_at: string;
}

/**
 * Returns persisted Golden Eval runs for `/eval`.
 * Public callers receive sanitized aggregate scorecards and per-slice numeric breakdowns;
 * raw per-case prompts/details (`caseResults`) are only included for authenticated admins.
 */
export async function GET(request: Request): Promise<NextResponse> {
  try {
    const auth = resolveAuthContext(request);
    const { searchParams } = new URL(request.url);

    const parsed = listEvalRunsQuerySchema.parse({
      limit: searchParams.get("limit") ?? undefined,
      label: searchParams.get("label") ?? undefined,
    });

    const params: unknown[] = [EVAL_WORKSPACE_ID];
    const conditions: string[] = ["workspace_id = $1"];

    if (parsed.label) {
      params.push(parsed.label);
      conditions.push(`label = $${params.length}`);
    }

    params.push(parsed.limit);
    const limitParam = `$${params.length}`;

    const result = await query<EvalRunRow>(
      `
        SELECT
          id, workspace_id, label, execution_mode, retrieval_mode,
          refusal_threshold, total_cases, fallback_count,
          summary_metrics, slice_metrics, case_results, created_at
        FROM eval_runs
        WHERE ${conditions.join(" AND ")}
        ORDER BY created_at DESC
        LIMIT ${limitParam}
      `,
      params,
    );

    const runs = result.rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      label: row.label,
      executionMode: row.execution_mode,
      retrievalMode: row.retrieval_mode,
      refusalThreshold: Number(row.refusal_threshold),
      totalCases: Number(row.total_cases),
      fallbackCount: Number(row.fallback_count),
      summaryMetrics: row.summary_metrics,
      sliceMetrics: row.slice_metrics,
      ...(auth.isAdmin ? { caseResults: row.case_results } : {}),
      createdAt: row.created_at,
    }));

    return NextResponse.json({
      workspaceId: EVAL_WORKSPACE_ID,
      isAdmin: auth.isAdmin,
      runs,
    });
  } catch (error) {
    return handleRouteError(error, "GET /api/eval/runs");
  }
}
