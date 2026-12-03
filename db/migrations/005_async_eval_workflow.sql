-- Day 5 Idempotent Migration:
-- Add asynchronous Upstash Workflow status tracking to eval_runs so multi-cell
-- Golden Eval runs (including Agent cells) can execute in checkpointed batches
-- with Gemini Free-tier RPM cooldowns inside Vercel Hobby's 60s function limit.

BEGIN;

ALTER TABLE eval_runs
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'COMPLETED';

ALTER TABLE eval_runs
  ADD COLUMN IF NOT EXISTS completed_cases INTEGER NOT NULL DEFAULT 0;

ALTER TABLE eval_runs
  ADD COLUMN IF NOT EXISTS workflow_run_id TEXT;

ALTER TABLE eval_runs
  ADD COLUMN IF NOT EXISTS error_message TEXT;

ALTER TABLE eval_runs
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint con
    INNER JOIN pg_class rel ON rel.oid = con.conrelid
    WHERE rel.relname = 'eval_runs'
      AND con.conname = 'eval_runs_status_check'
  ) THEN
    ALTER TABLE eval_runs
      ADD CONSTRAINT eval_runs_status_check
      CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED'));
  END IF;
END $$;

UPDATE eval_runs
SET completed_cases = total_cases
WHERE status = 'COMPLETED'
  AND completed_cases = 0
  AND total_cases > 0;

CREATE INDEX IF NOT EXISTS idx_eval_runs_workspace_status_created
  ON eval_runs (workspace_id, status, created_at DESC);

COMMIT;
