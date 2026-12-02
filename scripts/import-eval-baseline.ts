import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { closePool, query } from "../src/lib/db";
import type { EvalRunRecord } from "../src/lib/eval/runner";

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

interface EvalArtifactFile {
  label?: string;
  runs?: EvalRunRecord[];
}

async function main(): Promise<void> {
  loadEnvLocal();

  const argPath = process.argv[2]?.trim();
  const artifactPath = argPath
    ? path.resolve(process.cwd(), argPath)
    : path.resolve(process.cwd(), "evals/v1-baseline.json");

  if (!existsSync(artifactPath)) {
    throw new Error(`Eval artifact not found at ${artifactPath}`);
  }

  const parsed = JSON.parse(readFileSync(artifactPath, "utf8")) as EvalArtifactFile;
  if (!Array.isArray(parsed.runs) || parsed.runs.length === 0) {
    throw new Error(`No runs found in ${artifactPath}`);
  }

  console.log(
    `[import-eval-baseline] Importing ${parsed.runs.length} run(s) from ${artifactPath} (label=${parsed.label ?? "unknown"})...`,
  );

  let inserted = 0;
  let skipped = 0;

  for (const run of parsed.runs) {
    const res = await query<{ id: string }>(
      `
        INSERT INTO eval_runs (
          id,
          workspace_id,
          label,
          execution_mode,
          retrieval_mode,
          refusal_threshold,
          total_cases,
          fallback_count,
          summary_metrics,
          slice_metrics,
          case_results,
          created_at
        )
        SELECT
          $1::uuid,
          $2::text,
          $3::text,
          $4::text,
          $5::text,
          $6::double precision,
          $7::integer,
          $8::integer,
          $9::jsonb,
          $10::jsonb,
          $11::jsonb,
          $12::timestamptz
        WHERE NOT EXISTS (
          SELECT 1
          FROM eval_runs existing
          WHERE existing.workspace_id = $2::text
            AND existing.label = $3::text
            AND existing.execution_mode = $4::text
            AND existing.retrieval_mode = $5::text
        )
        ON CONFLICT (id) DO NOTHING
        RETURNING id
      `,
      [
        run.id,
        run.workspaceId,
        run.label,
        run.executionMode,
        run.retrievalMode,
        run.refusalThreshold,
        run.totalCases,
        run.fallbackCount,
        JSON.stringify(run.summaryMetrics),
        JSON.stringify(run.sliceMetrics),
        JSON.stringify(run.caseResults ?? []),
        run.createdAt,
      ],
    );

    if (res.rowCount && res.rowCount > 0) {
      inserted += 1;
      console.log(
        `  + Inserted ${run.label} · ${run.executionMode} + ${run.retrievalMode} (${run.id}, threshold=${run.refusalThreshold})`,
      );
    } else {
      skipped += 1;
      console.log(
        `  = Skipped existing ${run.label} · ${run.executionMode} + ${run.retrievalMode}`,
      );
    }
  }

  console.log(
    `[import-eval-baseline] Done: ${inserted} inserted, ${skipped} skipped (0 duplicates).`,
  );
}

main()
  .catch((err) => {
    console.error("[import-eval-baseline] Fatal error:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
  });
