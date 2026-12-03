import { NextResponse } from "next/server";
import { z } from "zod";

import type { ExecutionMode } from "@/lib/ask/sse";
import { resolveAuthContext } from "@/lib/auth";
import { query } from "@/lib/db";
import { EVAL_WORKSPACE_ID, type EvalCaseType } from "@/lib/eval/fixtures";
import type {
  EvalCaseGrade,
  EvalRunStatus,
  EvalSliceMetrics,
  EvalSummaryMetrics,
} from "@/lib/eval/runner";
import { handleRouteError } from "@/lib/http";
import type { RetrievalMode } from "@/lib/retrieval";

const listEvalRunsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  label: z.string().trim().min(1).max(100).optional(),
});

interface CompletedEvalRunRow {
  id: string;
  workspace_id: string;
  label: string;
  execution_mode: ExecutionMode;
  retrieval_mode: RetrievalMode;
  refusal_threshold: number;
  status: EvalRunStatus;
  total_cases: number;
  completed_cases: number;
  fallback_count: number;
  workflow_run_id: string | null;
  summary_metrics: EvalSummaryMetrics;
  slice_metrics: Record<EvalCaseType, EvalSliceMetrics>;
  case_results: EvalCaseGrade[];
  created_at: string;
  updated_at: string;
}

interface ActiveEvalRunRow {
  id: string;
  workspace_id: string;
  label: string;
  execution_mode: ExecutionMode;
  retrieval_mode: RetrievalMode;
  refusal_threshold: number;
  status: EvalRunStatus;
  total_cases: number;
  completed_cases: number;
  workflow_run_id: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Returns persisted Golden Eval runs for `/eval`.
 * - `runs` contains strictly `COMPLETED` runs (100% backwards-compatible with comparison
 *   tables and public scorecards). Raw per-case prompts/details (`caseResults`) are only
 *   included for authenticated admins.
 * - `activeRuns` (admin-only) contains `QUEUED`, `RUNNING`, and recent `FAILED` background
 *   workflow jobs for live progress polling in the UI.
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
    const conditions: string[] = ["workspace_id = $1", "status = 'COMPLETED'"];

    if (parsed.label) {
      params.push(parsed.label);
      conditions.push(`label = $${params.length}`);
    }

    params.push(parsed.limit);
    const limitParam = `$${params.length}`;

    const result = await query<CompletedEvalRunRow>(
      `
        SELECT
          id, workspace_id, label, execution_mode, retrieval_mode,
          refusal_threshold, status, total_cases, completed_cases, fallback_count,
          workflow_run_id, summary_metrics, slice_metrics, case_results,
          created_at, updated_at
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
      status: row.status,
      totalCases: Number(row.total_cases),
      completedCases: Number(row.completed_cases),
      fallbackCount: Number(row.fallback_count),
      workflowRunId: row.workflow_run_id,
      summaryMetrics: row.summary_metrics,
      sliceMetrics: row.slice_metrics,
      ...(auth.isAdmin ? { caseResults: row.case_results } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));

    let activeRuns: Array<{
      id: string;
      workspaceId: string;
      label: string;
      executionMode: ExecutionMode;
      retrievalMode: RetrievalMode;
      refusalThreshold: number;
      status: EvalRunStatus;
      totalCases: number;
      completedCases: number;
      workflowRunId: string | null;
      errorMessage: string | null;
      createdAt: string;
      updatedAt: string;
    }> = [];

    if (auth.isAdmin) {
      const activeRes = await query<ActiveEvalRunRow>(
        `
          SELECT
            id, workspace_id, label, execution_mode, retrieval_mode,
            refusal_threshold, status, total_cases, completed_cases,
            workflow_run_id, error_message, created_at, updated_at
          FROM eval_runs
          WHERE workspace_id = $1
            AND (
              status IN ('QUEUED', 'RUNNING')
              OR (status = 'FAILED' AND updated_at >= now() - interval '24 hours')
            )
          ORDER BY
            CASE status
              WHEN 'RUNNING' THEN 0
              WHEN 'QUEUED' THEN 1
              ELSE 2
            END ASC,
            created_at ASC
          LIMIT 12
        `,
        [EVAL_WORKSPACE_ID],
      );

      activeRuns = activeRes.rows.map((row) => ({
        id: row.id,
        workspaceId: row.workspace_id,
        label: row.label,
        executionMode: row.execution_mode,
        retrievalMode: row.retrieval_mode,
        refusalThreshold: Number(row.refusal_threshold),
        status: row.status,
        totalCases: Number(row.total_cases),
        completedCases: Number(row.completed_cases),
        workflowRunId: row.workflow_run_id,
        errorMessage: row.error_message,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
    }

    return NextResponse.json({
      workspaceId: EVAL_WORKSPACE_ID,
      isAdmin: auth.isAdmin,
      runs,
      ...(auth.isAdmin ? { activeRuns } : {}),
    });
  } catch (error) {
    return handleRouteError(error, "GET /api/eval/runs");
  }
}
