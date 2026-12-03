-- Margin (Cited Second Brain — Agentic FDE Edition)
-- PostgreSQL + pgvector 768-dim schema (raw SQL, no ORM)

CREATE EXTENSION IF NOT EXISTS vector;

-- 1. sources
CREATE TABLE IF NOT EXISTS sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id TEXT NOT NULL,
  access_level TEXT NOT NULL CHECK (access_level IN ('public', 'private')),
  title TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('markdown', 'pdf', 'youtube', 'github')),
  source_url TEXT,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'FETCHING', 'CHUNKING', 'EMBEDDING', 'INDEXED', 'FAILED')),
  chunks_total INTEGER NOT NULL DEFAULT 0,
  chunks_embedded INTEGER NOT NULL DEFAULT 0,
  chunks_skipped INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sources_workspace_access
  ON sources (workspace_id, access_level);

CREATE INDEX IF NOT EXISTS idx_sources_workspace_type
  ON sources (workspace_id, source_type);

CREATE INDEX IF NOT EXISTS idx_sources_workspace_type_title
  ON sources (workspace_id, source_type, title);

CREATE INDEX IF NOT EXISTS idx_sources_workspace_type_url
  ON sources (workspace_id, source_type, source_url);

-- 1b. source_ingestion_payloads (Claim-Check staging for async workflows)
CREATE TABLE IF NOT EXISTS source_ingestion_payloads (
  source_id UUID PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  raw_text TEXT,
  raw_bytes BYTEA,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. chunks
CREATE TABLE IF NOT EXISTS chunks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id UUID NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  access_level TEXT NOT NULL CHECK (access_level IN ('public', 'private')),
  chunk_index INTEGER NOT NULL,
  locator TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  embedding VECTOR(768) NOT NULL,
  embedding_model TEXT NOT NULL DEFAULT 'gemini-embedding-2',
  fts TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(locator, '')), 'A') ||
    setweight(to_tsvector('english', content), 'B')
  ) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_chunks_source_content_hash UNIQUE (source_id, content_hash)
);

CREATE INDEX IF NOT EXISTS idx_chunks_embedding_hnsw
  ON chunks USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_chunks_fts_gin
  ON chunks USING gin (fts);

CREATE INDEX IF NOT EXISTS idx_chunks_workspace_access
  ON chunks (workspace_id, access_level);

-- 3. query_traces
CREATE TABLE IF NOT EXISTS query_traces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id TEXT NOT NULL,
  access_level TEXT NOT NULL DEFAULT 'public' CHECK (access_level IN ('public', 'private')),
  query_text TEXT NOT NULL,
  execution_mode TEXT NOT NULL CHECK (execution_mode IN ('workflow', 'agent')),
  retrieval_mode TEXT NOT NULL CHECK (retrieval_mode IN ('hybrid', 'vector', 'fts')),
  model TEXT,
  fallback_used BOOLEAN NOT NULL DEFAULT false,
  step_count INTEGER NOT NULL DEFAULT 0,
  tool_calls_count INTEGER NOT NULL DEFAULT 0,
  top_similarity DOUBLE PRECISION,
  refused BOOLEAN NOT NULL DEFAULT false,
  cache_hit BOOLEAN NOT NULL DEFAULT false,
  embedding_ms INTEGER NOT NULL DEFAULT 0,
  retrieval_ms INTEGER NOT NULL DEFAULT 0,
  ttft_ms INTEGER,
  total_ms INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd NUMERIC(12, 8) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_query_traces_workspace_created
  ON query_traces (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_query_traces_workspace_access_created
  ON query_traces (workspace_id, access_level, created_at DESC);

-- 4. agent_steps
CREATE TABLE IF NOT EXISTS agent_steps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  trace_id UUID NOT NULL REFERENCES query_traces(id) ON DELETE CASCADE,
  step_number INTEGER NOT NULL,
  tool_name TEXT NOT NULL,
  tool_args JSONB NOT NULL DEFAULT '{}'::jsonb,
  tool_result_summary TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('OK', 'ERROR', 'TIMEOUT', 'BLOCKED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_agent_steps_trace_step
  ON agent_steps (trace_id, step_number);

-- 5. decision_memos
CREATE TABLE IF NOT EXISTS decision_memos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id TEXT NOT NULL,
  access_level TEXT NOT NULL DEFAULT 'public' CHECK (access_level IN ('public', 'private')),
  trace_id UUID REFERENCES query_traces(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  action_items JSONB NOT NULL DEFAULT '[]'::jsonb,
  cited_chunk_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
  status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
  reviewed_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_decision_memos_workspace_status
  ON decision_memos (workspace_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_decision_memos_workspace_access
  ON decision_memos (workspace_id, access_level, created_at DESC);

-- 6. audit_logs (append-only)
CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_workspace_created
  ON audit_logs (workspace_id, created_at DESC);

CREATE OR REPLACE FUNCTION prevent_audit_logs_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only; % operations are prohibited', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_logs_append_only ON audit_logs;
CREATE TRIGGER trg_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_logs_mutation();

-- 7. webhook_deliveries
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 8. eval_cases
CREATE TABLE IF NOT EXISTS eval_cases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id TEXT NOT NULL,
  access_level TEXT NOT NULL CHECK (access_level IN ('public', 'private')),
  case_type TEXT NOT NULL CHECK (case_type IN ('lookup', 'multi_hop', 'refusal', 'security_isolation', 'prompt_injection')),
  question TEXT NOT NULL,
  expected_source_id UUID REFERENCES sources(id) ON DELETE SET NULL,
  expected_tool TEXT,
  should_refuse BOOLEAN NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS idx_eval_cases_workspace_type
  ON eval_cases (workspace_id, case_type);

-- 9. eval_runs
CREATE TABLE IF NOT EXISTS eval_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id TEXT NOT NULL DEFAULT 'eval',
  label TEXT NOT NULL DEFAULT 'manual',
  execution_mode TEXT NOT NULL CHECK (execution_mode IN ('workflow', 'agent')),
  retrieval_mode TEXT NOT NULL CHECK (retrieval_mode IN ('hybrid', 'vector', 'fts')),
  refusal_threshold DOUBLE PRECISION NOT NULL,
  status TEXT NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED')),
  total_cases INTEGER NOT NULL DEFAULT 0,
  completed_cases INTEGER NOT NULL DEFAULT 0,
  fallback_count INTEGER NOT NULL DEFAULT 0,
  workflow_run_id TEXT,
  error_message TEXT,
  summary_metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
  slice_metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
  case_results JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_eval_runs_workspace_created
  ON eval_runs (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_eval_runs_workspace_status_created
  ON eval_runs (workspace_id, status, created_at DESC);
