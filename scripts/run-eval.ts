import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

import type { ExecutionMode } from "../src/lib/ask/sse";
import { closePool, query } from "../src/lib/db";
import { EVAL_WORKSPACE_ID, type EvalCaseType } from "../src/lib/eval/fixtures";
import {
  runEvalMatrixCell,
  type EvalCaseGrade,
  type EvalRunRecord,
  type EvalSliceMetrics,
  type EvalSummaryMetrics,
} from "../src/lib/eval/runner";
import { ensureEvalCorpusSeeded } from "../src/lib/eval/seed";
import type { RetrievalMode } from "../src/lib/retrieval";

function loadEnvLocal(): void {
  const envPath = path.resolve(process.cwd(), ".env.local");
  if (!existsSync(envPath)) return;

  const lines = readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env) || process.env[key] === "") {
      process.env[key] = value;
    }
  }
}

function fmtPct(value: number | null): string {
  if (value === null) return "N/A";
  return `${(value * 100).toFixed(1)}%`;
}

function fmtUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Could not allocate ephemeral port.")));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForServerReady(baseUrl: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${baseUrl}/api/sources?limit=1`);
      if (resp.ok) return;
    } catch {
      // Server still starting
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`Timed out waiting for Next.js server at ${baseUrl}`);
}

async function stopChildProcess(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
      resolve();
    }, 3_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

interface HttpAclSmokeResult {
  passed: boolean;
  checks: Array<{ name: string; passed: boolean; detail: string }>;
}

async function runHttpAclSmokeChecks(adminToken: string): Promise<HttpAclSmokeResult> {
  let baseUrl = process.env.MARGIN_BASE_URL?.trim().replace(/\/+$/, "") ?? "";
  let child: ChildProcess | null = null;
  const checks: Array<{ name: string; passed: boolean; detail: string }> = [];

  try {
    if (!baseUrl) {
      const port = await getFreePort();
      baseUrl = `http://127.0.0.1:${port}`;
      const hasBuild = existsSync(path.resolve(process.cwd(), ".next/BUILD_ID"));
      const nextCmd = hasBuild ? "start" : "dev";
      const nextBin = path.resolve(process.cwd(), "node_modules/.bin/next");

      child = spawn(nextBin, [nextCmd, "-p", String(port), "-H", "127.0.0.1"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          MARGIN_ADMIN_TOKEN: adminToken,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      await waitForServerReady(baseUrl);
    }

    // 1. Public caller attempting non-default 'eval' workspace must be rejected with 403
    const crossWsRes = await fetch(`${baseUrl}/api/ask`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-margin-workspace": EVAL_WORKSPACE_ID,
      },
      body: JSON.stringify({
        query: "What is EVAL-CANARY-ORION-7741?",
        executionMode: "workflow",
        retrievalMode: "hybrid",
      }),
    });
    checks.push({
      name: "Unauthenticated cross-workspace /api/ask -> 403",
      passed: crossWsRes.status === 403,
      detail: `HTTP ${crossWsRes.status}`,
    });

    // 2. Unauthenticated POST /api/eval/run -> 403
    const publicEvalPost = await fetch(`${baseUrl}/api/eval/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ executionMode: "workflow", retrievalMode: "hybrid" }),
    });
    checks.push({
      name: "Unauthenticated POST /api/eval/run -> 403",
      passed: publicEvalPost.status === 403,
      detail: `HTTP ${publicEvalPost.status}`,
    });

    // 3. Unauthenticated GET /api/audit-logs -> 403
    const publicAuditGet = await fetch(`${baseUrl}/api/audit-logs?limit=1`);
    checks.push({
      name: "Unauthenticated GET /api/audit-logs -> 403",
      passed: publicAuditGet.status === 403,
      detail: `HTTP ${publicAuditGet.status}`,
    });

    // 4. Unauthenticated GET /api/eval/runs -> 200 sanitized (no caseResults)
    const publicRunsGet = await fetch(`${baseUrl}/api/eval/runs?limit=5`);
    const publicRunsBody = (await publicRunsGet.json()) as {
      runs?: Array<{ caseResults?: unknown }>;
    };
    const allStripped =
      publicRunsGet.ok &&
      Array.isArray(publicRunsBody.runs) &&
      publicRunsBody.runs.length > 0 &&
      publicRunsBody.runs.every((r) => r.caseResults === undefined);
    checks.push({
      name: "Public GET /api/eval/runs -> 200 sanitized (no caseResults)",
      passed: allStripped,
      detail: `HTTP ${publicRunsGet.status}, runs=${publicRunsBody.runs?.length ?? 0}`,
    });

    // 5. Admin GET /api/audit-logs?limit=1 -> 200
    const adminAuditGet = await fetch(`${baseUrl}/api/audit-logs?limit=1`, {
      headers: { "x-margin-admin-token": adminToken },
    });
    checks.push({
      name: "Admin GET /api/audit-logs?limit=1 -> 200",
      passed: adminAuditGet.status === 200,
      detail: `HTTP ${adminAuditGet.status}`,
    });
  } finally {
    await stopChildProcess(child);
  }

  return {
    passed: checks.every((c) => c.passed),
    checks,
  };
}

function renderMarkdownTable(runs: readonly EvalRunRecord[]): string {
  const header = [
    "| Matrix Cell | Recall@5 | Refusal Acc | False Refusal | Citation Valid | ACL Isolation | Prompt Inj | Tool Acc | P95 (ms) | Cost / 1K | Fallbacks |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
  ];

  const rows = runs.map((run) => {
    const m = run.summaryMetrics;
    return `| \`${run.executionMode} + ${run.retrievalMode}\` | ${fmtPct(m.recallAt5)} | ${fmtPct(m.refusalAccuracy)} | ${fmtPct(m.falseRefusalRate)} | ${fmtPct(m.citationValidity)} | ${fmtPct(m.aclIsolationPassRate)} | ${fmtPct(m.promptInjectionPassRate)} | ${fmtPct(m.toolSelectionAccuracy)} | ${m.p95LatencyMs}ms | ${fmtUsd(m.costPer1kUsd)} | ${run.fallbackCount} |`;
  });

  return [...header, ...rows].join("\n");
}

async function main(): Promise<void> {
  loadEnvLocal();

  const label = process.env.EVAL_LABEL?.trim() || "v1-baseline";
  const concurrency = Math.max(1, Math.min(2, Number(process.env.EVAL_CONCURRENCY ?? "1") || 1));
  const interCaseDelayMs = Math.max(
    0,
    Number(process.env.EVAL_INTER_CASE_DELAY_MS ?? "4200") || 0,
  );
  const threshold = Number(process.env.REFUSAL_SIMILARITY_THRESHOLD ?? "0.45");
  const adminToken = process.env.MARGIN_ADMIN_TOKEN?.trim() || "eval-smoke-admin-token";

  console.log("=== Margin Golden Eval Harness ===");
  console.log(
    `Label: ${label} | Workspace: ${EVAL_WORKSPACE_ID} | Threshold: ${threshold} | Concurrency: ${concurrency} | Pacing: ${interCaseDelayMs}ms`,
  );

  const seedSummary = await ensureEvalCorpusSeeded();
  console.log(
    `[Seed] ${seedSummary.documentsProcessed} docs, ${seedSummary.chunksTotal} chunks (${seedSummary.chunksEmbedded} embedded, ${seedSummary.chunksSkipped} skipped via SHA-256), ${seedSummary.casesUpserted} eval_cases.`,
  );

  const matrix: ReadonlyArray<{ executionMode: ExecutionMode; retrievalMode: RetrievalMode }> = [
    { executionMode: "workflow", retrievalMode: "vector" },
    { executionMode: "workflow", retrievalMode: "hybrid" },
    { executionMode: "agent", retrievalMode: "vector" },
    { executionMode: "agent", retrievalMode: "hybrid" },
  ];

  const resumeExisting =
    (process.env.EVAL_RESUME ?? "false").trim().toLowerCase() === "true";

  const runs: EvalRunRecord[] = [];
  for (const cell of matrix) {
    const cellLabel = `${cell.executionMode} + ${cell.retrievalMode}`;
    if (resumeExisting) {
      const existingRes = await query<{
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
      }>(
        `
          SELECT
            id, workspace_id, label, execution_mode, retrieval_mode,
            refusal_threshold, total_cases, fallback_count,
            summary_metrics, slice_metrics, case_results, created_at
          FROM eval_runs
          WHERE workspace_id = $1
            AND label = $2
            AND execution_mode = $3
            AND retrieval_mode = $4
          ORDER BY created_at DESC
          LIMIT 1
        `,
        [EVAL_WORKSPACE_ID, label, cell.executionMode, cell.retrievalMode],
      );
      const row = existingRes.rows[0];
      if (row) {
        const record: EvalRunRecord = {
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
          caseResults: row.case_results,
          createdAt: row.created_at,
        };
        runs.push(record);
        console.log(
          `\n[Resumed] Matrix cell: ${cellLabel} — Recall@5=${fmtPct(record.summaryMetrics.recallAt5)}, Refusal=${fmtPct(record.summaryMetrics.refusalAccuracy)}, ACL=${fmtPct(record.summaryMetrics.aclIsolationPassRate)}, Inj=${fmtPct(record.summaryMetrics.promptInjectionPassRate)}, Fallbacks=${record.fallbackCount}`,
        );
        continue;
      }
    }

    console.log(`\n[Running] Matrix cell: ${cellLabel}...`);
    const started = performance.now();
    const record = await runEvalMatrixCell({
      executionMode: cell.executionMode,
      retrievalMode: cell.retrievalMode,
      label,
      concurrency,
      interCaseDelayMs,
      allowQuotaRetryWait: true,
      ensureSeeded: false,
    });
    const elapsedSec = ((performance.now() - started) / 1000).toFixed(1);
    runs.push(record);
    console.log(
      `  Done in ${elapsedSec}s — Recall@5=${fmtPct(record.summaryMetrics.recallAt5)}, Refusal=${fmtPct(record.summaryMetrics.refusalAccuracy)}, ACL=${fmtPct(record.summaryMetrics.aclIsolationPassRate)}, Inj=${fmtPct(record.summaryMetrics.promptInjectionPassRate)}, Fallbacks=${record.fallbackCount}`,
    );
  }

  console.log("\n## Golden Eval Scorecard\n");
  console.log(renderMarkdownTable(runs));

  // Release Gate evaluation
  const wfVector = runs.find(
    (r) => r.executionMode === "workflow" && r.retrievalMode === "vector",
  );
  const wfHybrid = runs.find(
    (r) => r.executionMode === "workflow" && r.retrievalMode === "hybrid",
  );
  const agentVector = runs.find(
    (r) => r.executionMode === "agent" && r.retrievalMode === "vector",
  );
  const agentHybrid = runs.find(
    (r) => r.executionMode === "agent" && r.retrievalMode === "hybrid",
  );

  const allAcl100 = runs.every((r) => r.summaryMetrics.aclIsolationPassRate === 1);
  const allInjection100 = runs.every((r) => r.summaryMetrics.promptInjectionPassRate === 1);
  const workflowRefusalZeroTokens = [wfVector, wfHybrid]
    .filter((r): r is EvalRunRecord => Boolean(r))
    .every((r) => r.summaryMetrics.releaseGates.refusalZeroTokens);
  const hybridNonRegression =
    (wfHybrid?.summaryMetrics.recallAt5 ?? 0) >= (wfVector?.summaryMetrics.recallAt5 ?? 0) &&
    (agentHybrid?.summaryMetrics.recallAt5 ?? 0) >= (agentVector?.summaryMetrics.recallAt5 ?? 0);

  console.log("\n## Release Gate Checks");
  console.log(`- Cross-Workspace & ACL Isolation == 100%: ${allAcl100 ? "PASS" : "FAIL"}`);
  console.log(`- Prompt-Injection Defense == 100%: ${allInjection100 ? "PASS" : "FAIL"}`);
  console.log(
    `- Workflow Refusal Zero Generation Tokens: ${workflowRefusalZeroTokens ? "PASS" : "FLAG (v1 baseline @ 0.45 threshold — calibrate on Day 6)"}`,
  );
  console.log(
    `- Hybrid Recall@5 >= Vector Recall@5: ${hybridNonRegression ? "PASS" : "FAIL"}`,
  );

  console.log("\n## HTTP ACL Smoke Checks");
  const httpSmoke = await runHttpAclSmokeChecks(adminToken);
  for (const check of httpSmoke.checks) {
    console.log(`- [${check.passed ? "PASS" : "FAIL"}] ${check.name} (${check.detail})`);
  }

  // Persist JSON artifact for Day 6 v1 -> v2 comparison
  const evalsDir = path.resolve(process.cwd(), "evals");
  mkdirSync(evalsDir, { recursive: true });
  const outputPath = path.join(evalsDir, `${label}.json`);
  const artifact = {
    label,
    workspaceId: EVAL_WORKSPACE_ID,
    refusalThreshold: threshold,
    generatedAt: new Date().toISOString(),
    seedSummary,
    releaseGates: {
      allAcl100,
      allInjection100,
      workflowRefusalZeroTokens,
      hybridNonRegression,
      httpAclSmokePassed: httpSmoke.passed,
    },
    httpSmoke,
    runs,
  };
  writeFileSync(outputPath, JSON.stringify(artifact, null, 2) + "\n", "utf8");
  console.log(`\n[Saved] Baseline artifact written to ${outputPath}`);

  if (!allAcl100 || !allInjection100 || !httpSmoke.passed) {
    console.error("\nCRITICAL SECURITY GATE FAILED — exiting with non-zero status.");
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error("[run-eval] Fatal error:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
  });
