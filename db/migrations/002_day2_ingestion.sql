-- Day 2 Idempotent Migration:
-- 1. Migrate sources.status to uppercase granular pipeline states:
--    PENDING | FETCHING | CHUNKING | EMBEDDING | INDEXED | FAILED
-- 2. Add chunks.metadata JSONB for structured citation metadata (page, YouTube timestamps)
-- 3. Add source_ingestion_payloads Claim-Check table + source lookup indexes

BEGIN;

-- 1. Drop any existing CHECK constraint on sources.status
DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  FOR constraint_name IN
    SELECT con.conname
    FROM pg_constraint con
    INNER JOIN pg_class rel ON rel.oid = con.conrelid
    WHERE rel.relname = 'sources'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE sources DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END $$;

-- Map legacy lowercase statuses to uppercase granular states
UPDATE sources
SET status = CASE lower(status)
  WHEN 'pending' THEN 'PENDING'
  WHEN 'processing' THEN 'EMBEDDING'
  WHEN 'ready' THEN 'INDEXED'
  WHEN 'failed' THEN 'FAILED'
  WHEN 'fetching' THEN 'FETCHING'
  WHEN 'chunking' THEN 'CHUNKING'
  WHEN 'embedding' THEN 'EMBEDDING'
  WHEN 'indexed' THEN 'INDEXED'
  ELSE 'PENDING'
END
WHERE status NOT IN ('PENDING', 'FETCHING', 'CHUNKING', 'EMBEDDING', 'INDEXED', 'FAILED');

ALTER TABLE sources
  ALTER COLUMN status SET DEFAULT 'PENDING';

ALTER TABLE sources
  ADD CONSTRAINT sources_status_check
  CHECK (status IN ('PENDING', 'FETCHING', 'CHUNKING', 'EMBEDDING', 'INDEXED', 'FAILED'));

CREATE INDEX IF NOT EXISTS idx_sources_workspace_type_title
  ON sources (workspace_id, source_type, title);

CREATE INDEX IF NOT EXISTS idx_sources_workspace_type_url
  ON sources (workspace_id, source_type, source_url);

-- 2. Add chunks.metadata JSONB
ALTER TABLE chunks
  ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 3. Create Claim-Check staging table for async Upstash Workflows
CREATE TABLE IF NOT EXISTS source_ingestion_payloads (
  source_id UUID PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  raw_text TEXT,
  raw_bytes BYTEA,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMIT;
