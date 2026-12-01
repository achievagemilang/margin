-- Day 4 Idempotent Migration:
-- 1. Add access_level ('public' | 'private'), model, and fallback_used columns to query_traces
--    for SQL-enforced trace ACL isolation and transparent fallback telemetry.
-- 2. Add composite index (workspace_id, access_level, created_at DESC) on query_traces.
-- 3. Create eval_runs table for persisted Golden Eval scorecards and v1 -> v2 comparison.

BEGIN;

ALTER TABLE query_traces
  ADD COLUMN IF NOT EXISTS access_level TEXT NOT NULL DEFAULT 'public';

ALTER TABLE query_traces
  ADD COLUMN IF NOT EXISTS model TEXT;

ALTER TABLE query_traces
  ADD COLUMN IF NOT EXISTS fallback_used BOOLEAN NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint con
    INNER JOIN pg_class rel ON rel.oid = con.conrelid
    WHERE rel.relname = 'query_traces'
      AND con.conname = 'query_traces_access_level_check'
  ) THEN
    ALTER TABLE query_traces
      ADD CONSTRAINT query_traces_access_level_check
      CHECK (access_level IN ('public', 'private'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_query_traces_workspace_access_created
  ON query_traces (workspace_id, access_level, created_at DESC);

CREATE TABLE IF NOT EXISTS eval_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id TEXT NOT NULL DEFAULT 'eval',
  label TEXT NOT NULL DEFAULT 'manual',
  execution_mode TEXT NOT NULL CHECK (execution_mode IN ('workflow', 'agent')),
  retrieval_mode TEXT NOT NULL CHECK (retrieval_mode IN ('hybrid', 'vector', 'fts')),
  refusal_threshold DOUBLE PRECISION NOT NULL,
  total_cases INTEGER NOT NULL DEFAULT 0,
  fallback_count INTEGER NOT NULL DEFAULT 0,
  summary_metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
  slice_metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
  case_results JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_eval_runs_workspace_created
  ON eval_runs (workspace_id, created_at DESC);

COMMIT;
