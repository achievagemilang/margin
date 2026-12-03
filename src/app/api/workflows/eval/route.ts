import { serve } from "@upstash/workflow/nextjs";

import { clearModel503Cooldowns } from "@/lib/ai";
import { query, withTransaction } from "@/lib/db";
import { EVAL_WORKSPACE_ID } from "@/lib/eval/fixtures";
import {
  aggregateEvalGrades,
  executeSingleEvalCase,
  getEvalBatchSize,
  getEvalWorkflowCooldownSeconds,
  loadEvalCases,
  mergeEvalCaseResults,
  runWithConcurrency,
  type EvalCaseGrade,
  type EvalCaseRow,
} from "@/lib/eval/runner";
import { ensureEvalCorpusSeeded } from "@/lib/eval/seed";
import { classifyUpstreamAiError } from "@/lib/http";
import {
  evalWorkflowPayloadSchema,
  getConfiguredWorkflowBaseUrl,
  verifyProductionQstashRequest,
  type EvalWorkflowPayload,
} from "@/lib/workflow";

export const maxDuration = 60;

function sanitizeWorkflowFailureMessage(failStatus: number, failResponse: unknown): string {
  const raw =
    typeof failResponse === "string"
      ? failResponse.trim()
      : failResponse !== undefined && failResponse !== null
        ? JSON.stringify(failResponse)
        : "";

  const upstream = classifyUpstreamAiError({ message: raw });
  if (upstream) {
    return upstream.message;
  }

  if (raw.length > 0) {
    const cleaned = raw.replace(/\s+/g, " ").slice(0, 260);
    return `Background evaluation failed (HTTP ${failStatus}): ${cleaned}`;
  }

  return `Background evaluation failed with status ${failStatus}.`;
}

async function persistSingleCaseGrade(
  evalRunId: string,
  grade: EvalCaseGrade,
  orderedCaseIds: readonly string[],
): Promise<number> {
  return withTransaction(async (client) => {
    const existingRes = await client.query<{ case_results: EvalCaseGrade[] | null }>(
      `
        SELECT case_results
        FROM eval_runs
        WHERE id = $1
        FOR UPDATE
      `,
      [evalRunId],
    );

    const existing = Array.isArray(existingRes.rows[0]?.case_results)
      ? existingRes.rows[0].case_results
      : [];
    const merged = mergeEvalCaseResults(existing, [grade], orderedCaseIds);

    await client.query(
      `
        UPDATE eval_runs
        SET status = 'RUNNING',
            completed_cases = $2,
            case_results = $3::jsonb,
            error_message = NULL,
            updated_at = now()
        WHERE id = $1
      `,
      [evalRunId, merged.length, JSON.stringify(merged)],
    );

    return merged.length;
  });
}

async function markRemainingRunsFailed(
  payload: EvalWorkflowPayload,
  errorMessage: string,
): Promise<void> {
  const runIds = payload.cells.map((c) => c.evalRunId);
  if (runIds.length === 0) return;

  const updated = await query<{
    id: string;
    execution_mode: string;
    retrieval_mode: string;
  }>(
    `
      UPDATE eval_runs
      SET status = 'FAILED',
          error_message = $2,
          updated_at = now()
      WHERE id = ANY($1::uuid[])
        AND status IN ('QUEUED', 'RUNNING')
      RETURNING id, execution_mode, retrieval_mode
    `,
    [runIds, errorMessage.slice(0, 1000)],
  );

  for (const row of updated.rows) {
    await query(
      `
        INSERT INTO audit_logs (
          workspace_id, actor, action, resource_type, resource_id, metadata
        )
        VALUES ($1, $2, 'eval.run_failed', 'eval_run', $3, $4::jsonb)
      `,
      [
        payload.auditWorkspaceId,
        payload.actor,
        row.id,
        JSON.stringify({
          eval_workspace: payload.workspaceId,
          label: payload.label,
          execution_mode: row.execution_mode,
          retrieval_mode: row.retrieval_mode,
          error: errorMessage.slice(0, 500),
        }),
      ],
    );
  }
}

const configuredWorkflowBaseUrl = getConfiguredWorkflowBaseUrl();

const { POST: workflowPost } = serve<EvalWorkflowPayload>(
  async (context) => {
    const payload = evalWorkflowPayloadSchema.parse(context.requestPayload);
    const cooldownSeconds = getEvalWorkflowCooldownSeconds();

    // Step 0: Idempotently ensure the eval fixture corpus is seeded and fetch canonical eval cases
    const seeded = await context.run("seed-eval-corpus", async () => {
      if (payload.workspaceId === EVAL_WORKSPACE_ID) {
        await ensureEvalCorpusSeeded();
      }
      const cases = await loadEvalCases(payload.workspaceId);
      if (cases.length === 0) {
        throw new Error(`No eval_cases found in workspace '${payload.workspaceId}'.`);
      }

      const runIds = payload.cells.map((c) => c.evalRunId);
      await query(
        `
          UPDATE eval_runs
          SET total_cases = $2,
              updated_at = now()
          WHERE id = ANY($1::uuid[])
        `,
        [runIds, cases.length],
      );

      return { cases };
    });

    const evalCases: EvalCaseRow[] = seeded.cases;
    const orderedCaseIds = evalCases.map((c) => c.id);

    for (let cellIdx = 0; cellIdx < payload.cells.length; cellIdx += 1) {
      const cell = payload.cells[cellIdx];
      const batchSize = getEvalBatchSize(cell.executionMode);
      const totalBatches = Math.ceil(evalCases.length / batchSize);
      let lastBatchLlmCalls = 0;

      for (let batchIdx = 0; batchIdx < totalBatches; batchIdx += 1) {
        const start = batchIdx * batchSize;
        const batchCases = evalCases.slice(start, start + batchSize);

        const batchSummary = await context.run(
          `cell-${cellIdx}-batch-${batchIdx}`,
          async () => {
            const stateRes = await query<{
              status: string;
              case_results: EvalCaseGrade[] | null;
            }>(
              `
                SELECT status, case_results
                FROM eval_runs
                WHERE id = $1
              `,
              [cell.evalRunId],
            );

            const currentRow = stateRes.rows[0];
            if (!currentRow) {
              throw new Error(`Eval run ${cell.evalRunId} no longer exists.`);
            }

            if (currentRow.status === "QUEUED") {
              await query(
                `
                  UPDATE eval_runs
                  SET status = 'RUNNING',
                      updated_at = now()
                  WHERE id = $1 AND status = 'QUEUED'
                `,
                [cell.evalRunId],
              );
            }

            const existingGrades = Array.isArray(currentRow.case_results)
              ? currentRow.case_results
              : [];
            const alreadyDoneIds = new Set(existingGrades.map((g) => g.caseId));
            const pendingCases = batchCases.filter((c) => !alreadyDoneIds.has(c.id));

            if (pendingCases.length === 0) {
              return {
                batchIndex: batchIdx,
                processedCount: 0,
                llmCallsUsed: 0,
                completedCases: existingGrades.length,
              };
            }

            if (cell.executionMode === "agent" && batchIdx === 0 && alreadyDoneIds.size === 0) {
              clearModel503Cooldowns();
            }

            let latestCompletedCount = existingGrades.length;
            const callCounts = await runWithConcurrency(
              pendingCases,
              payload.concurrency,
              0,
              async (evalCase) => {
                const { grade, llmCallsUsed } = await executeSingleEvalCase({
                  evalCase,
                  executionMode: cell.executionMode,
                  retrievalMode: cell.retrievalMode,
                });
                latestCompletedCount = await persistSingleCaseGrade(
                  cell.evalRunId,
                  grade,
                  orderedCaseIds,
                );
                return llmCallsUsed;
              },
            );

            const llmCallsUsed = callCounts.reduce((sum, n) => sum + n, 0);
            return {
              batchIndex: batchIdx,
              processedCount: pendingCases.length,
              llmCallsUsed,
              completedCases: latestCompletedCount,
            };
          },
        );

        lastBatchLlmCalls = batchSummary.llmCallsUsed;

        // Sleep between batches inside a cell to reset Gemini Free-tier 15 RPM window
        const hasMoreBatchesInCell = batchIdx < totalBatches - 1;
        if (hasMoreBatchesInCell && batchSummary.llmCallsUsed > 0 && cooldownSeconds > 0) {
          await context.sleep(`cell-${cellIdx}-sleep-${batchIdx}`, cooldownSeconds);
        }
      }

      // Finalize this matrix cell and record append-only audit log
      await context.run(`cell-${cellIdx}-finalize`, async () => {
        await withTransaction(async (client) => {
          const rowRes = await client.query<{
            status: string;
            case_results: EvalCaseGrade[] | null;
          }>(
            `
              SELECT status, case_results
              FROM eval_runs
              WHERE id = $1
              FOR UPDATE
            `,
            [cell.evalRunId],
          );

          const row = rowRes.rows[0];
          if (!row) {
            throw new Error(`Eval run ${cell.evalRunId} missing during finalization.`);
          }

          const rawGrades = Array.isArray(row.case_results) ? row.case_results : [];
          const orderedGrades = mergeEvalCaseResults(rawGrades, [], orderedCaseIds);
          const { summaryMetrics, sliceMetrics, fallbackCount } = aggregateEvalGrades(
            orderedGrades,
            cell.executionMode,
          );

          await client.query(
            `
              UPDATE eval_runs
              SET status = 'COMPLETED',
                  total_cases = $2,
                  completed_cases = $2,
                  fallback_count = $3,
                  summary_metrics = $4::jsonb,
                  slice_metrics = $5::jsonb,
                  case_results = $6::jsonb,
                  error_message = NULL,
                  updated_at = now()
              WHERE id = $1
            `,
            [
              cell.evalRunId,
              orderedGrades.length,
              fallbackCount,
              JSON.stringify(summaryMetrics),
              JSON.stringify(sliceMetrics),
              JSON.stringify(orderedGrades),
            ],
          );

          if (row.status !== "COMPLETED") {
            await client.query(
              `
                INSERT INTO audit_logs (
                  workspace_id, actor, action, resource_type, resource_id, metadata
                )
                VALUES ($1, $2, 'eval.run_completed', 'eval_run', $3, $4::jsonb)
              `,
              [
                payload.auditWorkspaceId,
                payload.actor,
                cell.evalRunId,
                JSON.stringify({
                  eval_workspace: payload.workspaceId,
                  label: payload.label,
                  execution_mode: cell.executionMode,
                  retrieval_mode: cell.retrievalMode,
                  total_cases: orderedGrades.length,
                  fallback_count: fallbackCount,
                  overall_pass_rate: summaryMetrics.overallPassRate,
                  workflow_run_id: context.workflowRunId,
                }),
              ],
            );
          }
        });
      });

      // Sleep between consecutive matrix cells so the next cell starts with a clean RPM bucket
      const hasMoreCells = cellIdx < payload.cells.length - 1;
      if (hasMoreCells && lastBatchLlmCalls > 0 && cooldownSeconds > 0) {
        await context.sleep(`inter-cell-sleep-${cellIdx}`, cooldownSeconds);
      }
    }

    return {
      status: "COMPLETED",
      label: payload.label,
      cellsCompleted: payload.cells.length,
    };
  },
  {
    ...(configuredWorkflowBaseUrl ? { baseUrl: configuredWorkflowBaseUrl } : {}),
    async failureFunction({ context, failStatus, failResponse }) {
      const parsed = evalWorkflowPayloadSchema.safeParse(context.requestPayload);
      if (parsed.success) {
        const message = sanitizeWorkflowFailureMessage(failStatus, failResponse);
        await markRemainingRunsFailed(parsed.data, message);
      }
    },
  },
);

export async function POST(request: Request): Promise<Response> {
  const verificationError = await verifyProductionQstashRequest(request);
  if (verificationError) {
    return verificationError;
  }
  return workflowPost(request);
}
