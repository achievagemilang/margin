import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { Pool } from "pg";

import { buildPoolConfig } from "../src/lib/db";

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

function parseSemver(version: string): { major: number; minor: number; patch: number } | null {
  const match = version.trim().match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: match[3] ? Number.parseInt(match[3], 10) : 0,
  };
}

function isPgvectorVersionSupported(version: string): boolean {
  const parsed = parseSemver(version);
  if (!parsed) return false;
  return parsed.major > 0 || parsed.minor >= 8;
}

const REQUIRED_TABLES = [
  "sources",
  "source_ingestion_payloads",
  "chunks",
  "query_traces",
  "agent_steps",
  "decision_memos",
  "audit_logs",
  "webhook_deliveries",
  "eval_cases",
  "eval_runs",
] as const;

const REQUIRED_COLUMNS: ReadonlyArray<{ table: string; column: string }> = [
  { table: "sources", column: "status" },
  { table: "sources", column: "chunks_total" },
  { table: "sources", column: "chunks_embedded" },
  { table: "sources", column: "chunks_skipped" },
  { table: "sources", column: "error_message" },
  { table: "chunks", column: "metadata" },
  { table: "chunks", column: "embedding" },
  { table: "chunks", column: "fts" },
  { table: "decision_memos", column: "access_level" },
  { table: "query_traces", column: "access_level" },
  { table: "query_traces", column: "model" },
  { table: "query_traces", column: "fallback_used" },
  { table: "eval_runs", column: "status" },
  { table: "eval_runs", column: "completed_cases" },
  { table: "eval_runs", column: "workflow_run_id" },
  { table: "eval_runs", column: "error_message" },
  { table: "eval_runs", column: "updated_at" },
];

const REQUIRED_INDEXES = [
  "idx_sources_workspace_access",
  "idx_sources_workspace_type",
  "idx_sources_workspace_type_title",
  "idx_sources_workspace_type_url",
  "idx_chunks_embedding_hnsw",
  "idx_chunks_fts_gin",
  "idx_chunks_workspace_access",
  "idx_query_traces_workspace_created",
  "idx_query_traces_workspace_access_created",
  "idx_agent_steps_trace_step",
  "idx_decision_memos_workspace_status",
  "idx_decision_memos_workspace_access",
  "idx_audit_logs_workspace_created",
  "idx_eval_cases_workspace_type",
  "idx_eval_runs_workspace_created",
  "idx_eval_runs_workspace_status_created",
] as const;

async function main(): Promise<void> {
  loadEnvLocal();

  const unpooledUrl = process.env.DATABASE_URL_UNPOOLED?.trim();
  const pooledUrl = process.env.DATABASE_URL?.trim();
  const connectionString = unpooledUrl || pooledUrl;

  if (!connectionString) {
    throw new Error(
      "Neither DATABASE_URL_UNPOOLED nor DATABASE_URL is set. Configure your Postgres connection string before running bootstrap-db.",
    );
  }

  const sourceEnvName = unpooledUrl ? "DATABASE_URL_UNPOOLED" : "DATABASE_URL";
  const parsedTarget = new URL(connectionString);
  console.log(
    `[bootstrap-db] Connecting via ${sourceEnvName} to ${parsedTarget.hostname}${parsedTarget.pathname}...`,
  );

  const pool = new Pool(buildPoolConfig(connectionString));

  try {
    // 1. Check PostgreSQL connectivity and pgvector extension (>= 0.8.0 for hnsw.iterative_scan)
    const pgVersionRes = await pool.query<{ version: string }>(`SELECT version() AS version`);
    console.log(`[bootstrap-db] PostgreSQL connected: ${pgVersionRes.rows[0]?.version.split(",")[0]}`);

    await pool.query(`CREATE EXTENSION IF NOT EXISTS vector`);
    const extRes = await pool.query<{ extversion: string }>(
      `SELECT extversion FROM pg_extension WHERE extname = 'vector'`,
    );
    const pgvectorVersion = extRes.rows[0]?.extversion;
    if (!pgvectorVersion) {
      throw new Error("pgvector extension failed to install or is not available on this database.");
    }
    if (!isPgvectorVersionSupported(pgvectorVersion)) {
      throw new Error(
        `pgvector ${pgvectorVersion} detected, but Margin requires pgvector >= 0.8.0 for SET LOCAL hnsw.iterative_scan = 'relaxed_order'.`,
      );
    }
    console.log(`[bootstrap-db] pgvector ${pgvectorVersion} verified (>= 0.8.0).`);

    // 2. Apply authoritative idempotent schema
    const schemaPath = path.resolve(process.cwd(), "db/schema.sql");
    if (!existsSync(schemaPath)) {
      throw new Error(`Schema file not found at ${schemaPath}`);
    }
    const schemaSql = readFileSync(schemaPath, "utf8");
    await pool.query(schemaSql);
    console.log("[bootstrap-db] Applied db/schema.sql cleanly.");

    // 3. Verify all required tables exist
    const tablesRes = await pool.query<{ table_name: string }>(
      `
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public'
      `,
    );
    const presentTables = new Set(tablesRes.rows.map((row) => row.table_name));
    const missingTables = REQUIRED_TABLES.filter((table) => !presentTables.has(table));
    if (missingTables.length > 0) {
      throw new Error(`Missing required tables after schema apply: ${missingTables.join(", ")}`);
    }
    console.log(`[bootstrap-db] Verified all ${REQUIRED_TABLES.length} tables.`);

    // 4. Verify Day 2–4 columns exist
    const columnsRes = await pool.query<{ table_name: string; column_name: string }>(
      `
        SELECT table_name, column_name
        FROM information_schema.columns
        WHERE table_schema = 'public'
      `,
    );
    const presentColumns = new Set(
      columnsRes.rows.map((row) => `${row.table_name}.${row.column_name}`),
    );
    const missingColumns = REQUIRED_COLUMNS.filter(
      ({ table, column }) => !presentColumns.has(`${table}.${column}`),
    );
    if (missingColumns.length > 0) {
      throw new Error(
        `Missing required Day 2-4 columns: ${missingColumns.map((c) => `${c.table}.${c.column}`).join(", ")}`,
      );
    }
    console.log(`[bootstrap-db] Verified all ${REQUIRED_COLUMNS.length} Day 2-4 columns.`);

    // 5. Verify all expected indexes exist
    const indexesRes = await pool.query<{ indexname: string }>(
      `
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = 'public'
      `,
    );
    const presentIndexes = new Set(indexesRes.rows.map((row) => row.indexname));
    const missingIndexes = REQUIRED_INDEXES.filter((idx) => !presentIndexes.has(idx));
    if (missingIndexes.length > 0) {
      throw new Error(`Missing required indexes: ${missingIndexes.join(", ")}`);
    }
    console.log(`[bootstrap-db] Verified all ${REQUIRED_INDEXES.length} indexes (including HNSW & GIN).`);

    // 6. Verify append-only immutability trigger on audit_logs
    const triggerRes = await pool.query<{ tgname: string; tgenabled: string }>(
      `
        SELECT tg.tgname, tg.tgenabled
        FROM pg_trigger tg
        INNER JOIN pg_class cls ON cls.oid = tg.tgrelid
        INNER JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
        WHERE nsp.nspname = 'public'
          AND cls.relname = 'audit_logs'
          AND tg.tgname = 'trg_audit_logs_append_only'
          AND NOT tg.tgisinternal
      `,
    );
    const trigger = triggerRes.rows[0];
    if (!trigger || trigger.tgenabled === "D") {
      throw new Error(
        "Required append-only trigger trg_audit_logs_append_only on audit_logs is missing or disabled.",
      );
    }
    console.log("[bootstrap-db] Verified append-only trigger trg_audit_logs_append_only on audit_logs.");

    console.log("[bootstrap-db] SUCCESS — Database is bootstrapped and ready.");
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error("[bootstrap-db] FAILED:", error instanceof Error ? error.message : error);
  process.exit(1);
});
