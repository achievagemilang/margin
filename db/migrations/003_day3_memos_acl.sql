-- Day 3 Idempotent Migration:
-- 1. Add explicit access_level ('public' | 'private') column to decision_memos
--    for SQL-enforced ACL isolation and run-level private taint tracking.
-- 2. Backfill any existing memo referencing a private chunk to access_level = 'private'.
-- 3. Add composite workspace/access/created_at index.

BEGIN;

ALTER TABLE decision_memos
  ADD COLUMN IF NOT EXISTS access_level TEXT NOT NULL DEFAULT 'public';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint con
    INNER JOIN pg_class rel ON rel.oid = con.conrelid
    WHERE rel.relname = 'decision_memos'
      AND con.conname = 'decision_memos_access_level_check'
  ) THEN
    ALTER TABLE decision_memos
      ADD CONSTRAINT decision_memos_access_level_check
      CHECK (access_level IN ('public', 'private'));
  END IF;
END $$;

UPDATE decision_memos m
SET access_level = 'private'
WHERE m.access_level = 'public'
  AND EXISTS (
    SELECT 1
    FROM chunks c
    WHERE c.id = ANY(m.cited_chunk_ids)
      AND c.access_level = 'private'
  );

CREATE INDEX IF NOT EXISTS idx_decision_memos_workspace_access
  ON decision_memos (workspace_id, access_level, created_at DESC);

COMMIT;
