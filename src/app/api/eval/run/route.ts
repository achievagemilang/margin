import { NextResponse } from "next/server";
import { z } from "zod";

import { assertAdmin, resolveAuthContext } from "@/lib/auth";
import { query } from "@/lib/db";
import { EVAL_WORKSPACE_ID } from "@/lib/eval/fixtures";
import { runEvalMatrixCell } from "@/lib/eval/runner";
import { ApiError, handleRouteError } from "@/lib/http";

export const maxDuration = 60;

const runEvalBodySchema = z.object({
  executionMode: z.enum(["workflow", "agent"]).default("workflow"),
  retrievalMode: z.enum(["hybrid", "vector", "fts"]).default("hybrid"),
  label: z.string().trim().min(1).max(80).default("ui-run"),
  concurrency: z.coerce.number().int().min(1).max(2).default(2),
});

/**
 * Admin-only Golden Eval trigger (403 for unauthenticated callers).
 * Executes 1 `(executionMode, retrievalMode)` matrix cell per HTTP request to stay safely
 * within Vercel Hobby's 60-second serverless duration limit.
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

    const parsed = runEvalBodySchema.parse(rawJson);

    const run = await runEvalMatrixCell({
      executionMode: parsed.executionMode,
      retrievalMode: parsed.retrievalMode,
      label: parsed.label,
      concurrency: parsed.concurrency,
      workspaceId: EVAL_WORKSPACE_ID,
      ensureSeeded: true,
    });

    await query(
      `
        INSERT INTO audit_logs (
          workspace_id, actor, action, resource_type, resource_id, metadata
        )
        VALUES ($1, $2, 'eval.run_completed', 'eval_run', $3, $4::jsonb)
      `,
      [
        auth.workspaceId,
        auth.actor,
        run.id,
        JSON.stringify({
          eval_workspace: EVAL_WORKSPACE_ID,
          label: run.label,
          execution_mode: run.executionMode,
          retrieval_mode: run.retrievalMode,
          total_cases: run.totalCases,
          fallback_count: run.fallbackCount,
          overall_pass_rate: run.summaryMetrics.overallPassRate,
        }),
      ],
    );

    return NextResponse.json({ run });
  } catch (error) {
    return handleRouteError(error, "POST /api/eval/run");
  }
}
