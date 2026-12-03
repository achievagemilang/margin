import assert from "node:assert/strict";

import { normalizeRunEvalRequest } from "../src/lib/eval/request";
import {
  DEFAULT_EVAL_AGENT_BATCH_SIZE,
  DEFAULT_EVAL_WORKFLOW_BATCH_SIZE,
  DEFAULT_EVAL_WORKFLOW_COOLDOWN_SECONDS,
  getEvalBatchSize,
  getEvalWorkflowCooldownSeconds,
  mergeEvalCaseResults,
  type EvalCaseGrade,
} from "../src/lib/eval/runner";
import { classifyUpstreamAiError, handleRouteError } from "../src/lib/http";
import { evalWorkflowPayloadSchema } from "../src/lib/workflow";

function makeGrade(caseId: string, passed: boolean): EvalCaseGrade {
  return {
    caseId,
    caseType: "lookup",
    accessLevel: "public",
    question: `Question ${caseId}`,
    traceId: `trace-${caseId}`,
    passed,
    recallAt5: passed,
    refused: false,
    expectedRefusal: false,
    citationValid: passed,
    citationCount: passed ? 1 : 0,
    strippedCitationCount: 0,
    aclPassed: null,
    promptInjectionPassed: null,
    toolSelectionPassed: null,
    modelUsed: "gemini-3.5-flash-lite",
    fallbackUsed: false,
    cooldownShortCircuit: false,
    topSimilarity: 0.82,
    totalMs: 900,
    inputTokens: 1000,
    outputTokens: 80,
    costUsd: 0.0001,
    proposedMemoCount: 0,
    toolNamesUsed: [],
    failureReason: passed ? null : "failed",
  };
}

async function runTests(): Promise<void> {
  // 1. mergeEvalCaseResults idempotency, override, and canonical ordering
  {
    const g1 = makeGrade("case-1", false);
    const g2 = makeGrade("case-2", true);
    const g1Retry = makeGrade("case-1", true);
    const g3 = makeGrade("case-3", true);

    const merged = mergeEvalCaseResults(
      [g2, g1],
      [g3, g1Retry],
      ["case-1", "case-2", "case-3"],
    );

    assert.equal(merged.length, 3, "should deduplicate retried caseId");
    assert.deepEqual(
      merged.map((g) => g.caseId),
      ["case-1", "case-2", "case-3"],
      "should preserve canonical eval_cases order",
    );
    assert.equal(merged[0].passed, true, "incoming retry grade should replace prior grade");
  }

  // 2. normalizeRunEvalRequest backwards compatibility & multi-cell deduplication
  {
    const single = normalizeRunEvalRequest({
      executionMode: "workflow",
      retrievalMode: "vector",
      label: "prod-v2-calibrated",
    });
    assert.deepEqual(single, {
      cells: [{ executionMode: "workflow", retrievalMode: "vector" }],
      label: "prod-v2-calibrated",
      concurrency: 2,
    });

    const multi = normalizeRunEvalRequest({
      cells: [
        { executionMode: "workflow", retrievalMode: "hybrid" },
        { executionMode: "workflow", retrievalMode: "vector" },
        { executionMode: "workflow", retrievalMode: "hybrid" },
        { executionMode: "agent", retrievalMode: "hybrid" },
        { executionMode: "agent", retrievalMode: "vector" },
      ],
      label: "v2-manual-calibrated",
      concurrency: 1,
    });
    assert.equal(multi.cells.length, 4, "duplicate cells should be deduplicated");
    assert.deepEqual(
      multi.cells.map((c) => `${c.executionMode}:${c.retrievalMode}`),
      ["workflow:hybrid", "workflow:vector", "agent:hybrid", "agent:vector"],
    );
    assert.equal(multi.concurrency, 1);

    const emptyDefault = normalizeRunEvalRequest({});
    assert.deepEqual(emptyDefault.cells, [{ executionMode: "workflow", retrievalMode: "hybrid" }]);
  }

  // 3. Upstream Gemini 429/503 classification & handleRouteError mapping
  {
    const err429 = Object.assign(
      new Error('{"error":{"code":429,"message":"Quota exceeded, please retry in 42.3s","status":"RESOURCE_EXHAUSTED"}}'),
      { status: 429 },
    );
    const classified429 = classifyUpstreamAiError(err429);
    assert.ok(classified429);
    assert.equal(classified429.status, 429);
    assert.equal(classified429.code, "UPSTREAM_RATE_LIMITED");
    assert.equal(classified429.retryAfterSeconds, 43);

    const resp429 = handleRouteError(err429, "test-429");
    assert.equal(resp429.status, 429);
    assert.equal(resp429.headers.get("Retry-After"), "43");
    const body429 = (await resp429.json()) as { error: { code: string; message: string } };
    assert.equal(body429.error.code, "UPSTREAM_RATE_LIMITED");
    assert.ok(!body429.error.message.includes("Quota exceeded"), "should not leak raw SDK payload");

    const err503 = Object.assign(new Error("503 UNAVAILABLE"), { status: 503 });
    const resp503 = handleRouteError(err503, "test-503");
    assert.equal(resp503.status, 503);
    assert.equal(resp503.headers.get("Retry-After"), "15");
    const body503 = (await resp503.json()) as { error: { code: string; message: string } };
    assert.equal(body503.error.code, "UPSTREAM_UNAVAILABLE");

    const resp500 = handleRouteError(new Error("sensitive sql detail"), "test-500");
    assert.equal(resp500.status, 500);
    const body500 = (await resp500.json()) as { error: { code: string; message: string } };
    assert.equal(body500.error.code, "INTERNAL_ERROR");
    assert.equal(body500.error.message, "An unexpected internal error occurred.");
  }

  // 4. Batch size & cooldown config defaults and bounds
  {
    delete process.env.EVAL_WORKFLOW_BATCH_SIZE;
    delete process.env.EVAL_AGENT_BATCH_SIZE;
    delete process.env.EVAL_WORKFLOW_COOLDOWN_SECONDS;

    assert.equal(getEvalBatchSize("workflow"), DEFAULT_EVAL_WORKFLOW_BATCH_SIZE);
    assert.equal(getEvalBatchSize("agent"), DEFAULT_EVAL_AGENT_BATCH_SIZE);
    assert.equal(getEvalWorkflowCooldownSeconds(), DEFAULT_EVAL_WORKFLOW_COOLDOWN_SECONDS);

    process.env.EVAL_AGENT_BATCH_SIZE = "99";
    process.env.EVAL_WORKFLOW_COOLDOWN_SECONDS = "0";
    assert.equal(getEvalBatchSize("agent"), 10, "agent batch size should clamp to max 10");
    assert.equal(getEvalWorkflowCooldownSeconds(), 0, "cooldown=0 should be permitted for paid tier");
  }

  // 5. Eval workflow payload schema validation
  {
    const parsed = evalWorkflowPayloadSchema.parse({
      workspaceId: "eval",
      label: "v2-manual-calibrated",
      actor: "admin",
      auditWorkspaceId: "default",
      concurrency: 2,
      cells: [
        {
          evalRunId: "11111111-1111-4111-8111-111111111111",
          executionMode: "workflow",
          retrievalMode: "hybrid",
        },
        {
          evalRunId: "22222222-2222-4222-8222-222222222222",
          executionMode: "agent",
          retrievalMode: "vector",
        },
      ],
    });
    assert.equal(parsed.cells.length, 2);
  }

  console.log("[test-eval-workflow] All assertions passed.");
}

runTests().catch((err) => {
  console.error("[test-eval-workflow] FAILED:", err);
  process.exit(1);
});
