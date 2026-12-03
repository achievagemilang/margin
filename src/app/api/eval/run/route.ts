import { NextResponse } from "next/server";

import { assertAdmin, resolveAuthContext } from "@/lib/auth";
import { query, withTransaction } from "@/lib/db";
import { EVAL_FIXTURE_CASES, EVAL_WORKSPACE_ID } from "@/lib/eval/fixtures";
import { normalizeRunEvalRequest } from "@/lib/eval/request";
import type { EvalRunStatus } from "@/lib/eval/runner";
import { ApiError, handleRouteError } from "@/lib/http";
import { getRefusalSimilarityThreshold } from "@/lib/retrieval";
import { triggerEvalWorkflow } from "@/lib/workflow";

export const maxDuration = 60;

const STALE_RUN_TIMEOUT_MINUTES = 20;

interface InsertedEvalRunRow {
  id: string;
  workspace_id: string;
  label: string;
  execution_mode: "workflow" | "agent";
  retrieval_mode: "hybrid" | "vector" | "fts";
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
 * Admin-only Golden Eval trigger (403 for unauthenticated callers).
 * Enqueues 1 sequential Upstash Workflow covering all selected matrix cells so
 * multi-cell runs (including Agent mode) execute in checkpointed batches with
 * Gemini Free-tier RPM cooldowns inside Vercel Hobby's 60s function limit.
 */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const auth = resolveAuthContext(request);
    assertAdmin(auth, "run golden evaluations");

    let rawJson: unknown = {};
    const rawText = await request.text();
    if (rawText.trim().length > 0) {
      try {
        rawJson = JSON.parse(rawText);
      } catch {
        throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON.");
      }
    }

    const parsed = normalizeRunEvalRequest(rawJson);
    const refusalThreshold = getRefusalSimilarityThreshold();
    const initialTotalCases = EVAL_FIXTURE_CASES.length;

    const insertedRuns = await withTransaction(async (client) => {
      // Auto-expire abandoned runs untouched for >20 minutes so evals never lock permanently
      await client.query(
        `
          UPDATE eval_runs
          SET status = 'FAILED',
              error_message = 'Background evaluation timed out before completion.',
              updated_at = now()
          WHERE workspace_id = $1
            AND status IN ('QUEUED', 'RUNNING')
            AND updated_at < now() - ($2::text || ' minutes')::interval
        `,
        [EVAL_WORKSPACE_ID, String(STALE_RUN_TIMEOUT_MINUTES)],
      );

      // Guard against concurrent workflows colliding on Gemini's 15 RPM quota
      const activeRes = await client.query<{ id: string }>(
        `
          SELECT id
          FROM eval_runs
          WHERE workspace_id = $1
            AND status IN ('QUEUED', 'RUNNING')
          LIMIT 1
        `,
        [EVAL_WORKSPACE_ID],
      );

      if (activeRes.rows.length > 0) {
        throw new ApiError(
          409,
          "EVAL_ALREADY_RUNNING",
          "A background Golden Eval workflow is already in progress. Wait for it to finish before starting another.",
        );
      }

      const rows: InsertedEvalRunRow[] = [];
      for (const cell of parsed.cells) {
        const res = await client.query<InsertedEvalRunRow>(
          `
            INSERT INTO eval_runs (
              workspace_id,
              label,
              execution_mode,
              retrieval_mode,
              refusal_threshold,
              status,
              total_cases,
              completed_cases,
              fallback_count,
              summary_metrics,
              slice_metrics,
              case_results
            )
            VALUES ($1, $2, $3, $4, $5, 'QUEUED', $6, 0, 0, '{}'::jsonb, '{}'::jsonb, '[]'::jsonb)
            RETURNING
              id, workspace_id, label, execution_mode, retrieval_mode,
              refusal_threshold, status, total_cases, completed_cases,
              workflow_run_id, error_message, created_at, updated_at
          `,
          [
            EVAL_WORKSPACE_ID,
            parsed.label,
            cell.executionMode,
            cell.retrievalMode,
            refusalThreshold,
            initialTotalCases,
          ],
        );
        rows.push(res.rows[0]);
      }

      return rows;
    });

    let workflowRunId: string;
    try {
      const triggered = await triggerEvalWorkflow(
        {
          workspaceId: EVAL_WORKSPACE_ID,
          label: parsed.label,
          actor: auth.actor,
          auditWorkspaceId: auth.workspaceId,
          concurrency: parsed.concurrency,
          cells: insertedRuns.map((row) => ({
            evalRunId: row.id,
            executionMode: row.execution_mode,
            retrievalMode: row.retrieval_mode,
          })),
        },
        request,
      );
      workflowRunId = triggered.workflowRunId;
    } catch (triggerError) {
      const runIds = insertedRuns.map((r) => r.id);
      const safeErr =
        triggerError instanceof Error
          ? triggerError.message.slice(0, 300)
          : "Failed to enqueue background evaluation workflow.";
      await query(
        `
          UPDATE eval_runs
          SET status = 'FAILED',
              error_message = $2,
              updated_at = now()
          WHERE id = ANY($1::uuid[])
        `,
        [runIds, safeErr],
      );
      throw new ApiError(
        502,
        "WORKFLOW_TRIGGER_FAILED",
        "Failed to enqueue background Golden Eval workflow. Verify QStash configuration and retry.",
      );
    }

    const runIds = insertedRuns.map((r) => r.id);
    await query(
      `
        UPDATE eval_runs
        SET workflow_run_id = $2,
            updated_at = now()
        WHERE id = ANY($1::uuid[])
      `,
      [runIds, workflowRunId],
    );

    await query(
      `
        INSERT INTO audit_logs (
          workspace_id, actor, action, resource_type, resource_id, metadata
        )
        VALUES ($1, $2, 'eval.batch_enqueued', 'eval_workflow', $3, $4::jsonb)
      `,
      [
        auth.workspaceId,
        auth.actor,
        workflowRunId,
        JSON.stringify({
          eval_workspace: EVAL_WORKSPACE_ID,
          label: parsed.label,
          cell_count: insertedRuns.length,
          cells: insertedRuns.map((r) => ({
            id: r.id,
            execution_mode: r.execution_mode,
            retrieval_mode: r.retrieval_mode,
          })),
        }),
      ],
    );

    const activeRuns = insertedRuns.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      label: row.label,
      executionMode: row.execution_mode,
      retrievalMode: row.retrieval_mode,
      refusalThreshold: Number(row.refusal_threshold),
      status: row.status,
      totalCases: Number(row.total_cases),
      completedCases: Number(row.completed_cases),
      workflowRunId,
      errorMessage: row.error_message,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));

    return NextResponse.json(
      {
        workflowRunId,
        runs: activeRuns,
      },
      { status: 202 },
    );
  } catch (error) {
    return handleRouteError(error, "POST /api/eval/run");
  }
}
