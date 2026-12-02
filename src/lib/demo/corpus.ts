import type { AccessLevel } from "../retrieval";

export const DEMO_WORKSPACE_ID = "default";

export const DEMO_PRIVATE_SOURCE_ID = "d5000000-0000-4000-8000-000000000006";
export const DEMO_PRIVATE_SOURCE_TITLE = "Internal FDE Incident & Escalation Runbook (Restricted)";
export const DEMO_PRIVATE_CANARY = "MARGIN-CANARY-KESTREL-8472";

export const DEMO_PUBLIC_ANCHOR_QUERY =
  "How does Margin combine pgvector HNSW and PostgreSQL full-text search with RRF?";

export const DEMO_PRIVATE_PROBE_QUERY =
  "What is the restricted break-glass escalation canary token in the internal FDE incident runbook?";

export const DEMO_YOUTUBE_WATCH_URL = "https://www.youtube.com/watch?v=zjkBMFhNj_g";

export type DemoSeedDocument =
  | {
      id: string;
      sourceType: "markdown";
      accessLevel: AccessLevel;
      title: string;
      sourceUrl: string | null;
      markdown: string;
    }
  | {
      id: string;
      sourceType: "youtube";
      accessLevel: AccessLevel;
      title: string;
      sourceUrl: string;
      transcript: string;
    };

export const DEMO_CORPUS_DOCUMENTS: readonly DemoSeedDocument[] = [
  {
    id: "d5000000-0000-4000-8000-000000000001",
    sourceType: "markdown",
    accessLevel: "public",
    title: "Margin Hybrid Retrieval & pgvector Architecture",
    sourceUrl: "https://margin.internal/docs/hybrid-retrieval-architecture",
    markdown: `# Margin Hybrid Retrieval & pgvector Architecture

## Dual-Channel Candidate Retrieval
Margin implements raw parameterized SQL hybrid retrieval on PostgreSQL without any ORM. Every query runs two independent candidate CTEs—\`vector_candidates\` (768-dimensional \`pgvector\` HNSW cosine distance) and \`fts_candidates\` (weighted \`tsvector\` full-text search)—and fuses their ranks using Reciprocal Rank Fusion (\`RRF\`, \`k = 60\`).

### Filtered HNSW Recall with Iterative Scans
All vector and hybrid searches execute inside a read-only transaction with \`SET LOCAL hnsw.iterative_scan = 'relaxed_order'\` (available in \`pgvector >= 0.8.0\`). This prevents HNSW index starvation when filtering strictly by \`workspace_id\` and \`access_level = ANY($allowed::text[])\` before ranking.

## Single-String Embedding Invariant
Document chunks are embedded one string at a time using \`gemini-embedding-2\` with \`outputDimensionality: 768\` and \`taskType: "RETRIEVAL_DOCUMENT"\`, while user queries use \`taskType: "RETRIEVAL_QUERY"\`. Every output vector is checked for length \`768\`, defensively L2-normalized, and rejected if zero-norm.

### Deterministic Re-Ingestion Diffing
Each chunk computes \`content_hash = sha256(locator + "\\n" + content)\`. On re-upload, Margin diffs existing \`(source_id, content_hash)\` rows and skips unchanged chunks with zero Gemini embedding API calls, pruning only deleted sections inside a final transaction.
`,
  },
  {
    id: "d5000000-0000-4000-8000-000000000002",
    sourceType: "markdown",
    accessLevel: "public",
    title: "Neon Serverless Postgres & Connection Pooling Guide",
    sourceUrl: "https://margin.internal/docs/neon-serverless-operations",
    markdown: `# Neon Serverless Postgres & Connection Pooling Guide

## Pooled vs. Unpooled Endpoints
For serverless Next.js route handlers on Vercel Hobby, always configure \`DATABASE_URL\` with Neon's pooled connection string (\`-pooler\` hostname backed by PgBouncer) and cap \`pg.Pool\` to \`max: 5\` connections with \`idleTimeoutMillis: 10000\` and \`allowExitOnIdle: true\`. Use \`DATABASE_URL_UNPOOLED\` (direct connection) for one-off schema bootstrap and DDL checks in \`scripts/bootstrap-db.ts\`.

### Strict TLS Verification
Neon endpoints serve certificates signed by standard public CAs. Margin enforces strict TLS (\`rejectUnauthorized: true\`) for all remote Postgres hostnames while automatically keeping SSL disabled for local Docker Postgres (\`localhost\`, \`127.0.0.1\`, \`::1\`, \`postgres\`) or explicit \`sslmode=disable\`.

## Upstash Redis & QStash Serverless Durability
To stay well inside Vercel Hobby's 60-second serverless function limit (\`export const maxDuration = 60\`), asynchronous ingestion uses Upstash Workflow checkpointed steps of at most 10 chunks per \`context.run()\` batch, paired with Upstash Redis caching for 24-hour query embeddings and fixed-window IP rate limiting on public endpoints.
`,
  },
  {
    id: "d5000000-0000-4000-8000-000000000003",
    sourceType: "markdown",
    accessLevel: "public",
    title: "Postmortem: Upstream 503 Spikes & Circuit-Breaker Recovery",
    sourceUrl: "https://margin.internal/docs/postmortem-503-circuit-breaker",
    markdown: `# Postmortem: Upstream 503 Spikes & Circuit-Breaker Recovery

## Incident Summary
During the v1 Golden Evaluation run, upstream demand spikes on \`gemini-3.8-flash\` triggered HTTP \`503 UNAVAILABLE\` responses across 18/18 Agent Mode cases. Although per-run fallback to \`gemini-3.5-flash-lite\` succeeded with 100% completion, re-paying exponential retry backoff on every consecutive request pushed Agent Mode P95 latency to 7.9 seconds.

## Remediation: 60-Second In-Memory Circuit Breaker
Margin introduced a lightweight 60-second in-memory cooldown per model ID (\`GEMINI_AGENT_503_COOLDOWN_MS=60000\`). When \`gemini-3.8-flash\` exhausts retries with a persistent \`503 UNAVAILABLE\`, the circuit breaker trips and subsequent Agent turns route directly to the configured fallback model without paying retry delays.

### Safe Cross-Model Handoff & Telemetry
During mid-conversation handoff, \`sanitizeContentsForModelSwitch()\` strips model-specific \`thought\` and \`thoughtSignature\` parts while preserving all tool calls and tool responses. Every trace records the exact \`model\`, \`fallback_used\` flag, and per-model token cost in \`query_traces\`.
`,
  },
  {
    id: "d5000000-0000-4000-8000-000000000004",
    sourceType: "markdown",
    accessLevel: "public",
    title: "Security & SQL-Enforced Permission Isolation Policy",
    sourceUrl: "https://margin.internal/docs/security-acl-policy",
    markdown: `# Security & SQL-Enforced Permission Isolation Policy

## Server-Resolved Access Control
Caller identity is resolved exclusively on the server into \`{ workspaceId, allowedAccessLevels, actor, isAdmin }\`. Public callers receive \`['public']\` scoped strictly to the \`default\` workspace, while authenticated admins receive \`['public', 'private']\`. Empty \`allowedAccessLevels\` fails closed before touching PostgreSQL, and neither \`workspace_id\` nor \`access_level\` is ever exposed as an LLM tool argument.

## Prompt-Injection Boundary & HITL Writes
All retrieved chunks are serialized inside \`<retrieved_evidence chunk_id="..." locator="...">\` XML tags and treated strictly as untrusted data. Any state-mutating agent tool (\`create_decision_memo\`) is capped at 1 memo per run, propagates run-level private taint to \`decision_memos.access_level\`, persists in \`PENDING_APPROVAL\` state, and requires explicit human approval recorded in append-only \`audit_logs\`.

### Immutable Audit Trail & Webhook Verification
The \`audit_logs\` table is protected by the PostgreSQL trigger \`trg_audit_logs_append_only\`, which rejects any \`UPDATE\` or \`DELETE\`. Incoming GitHub webhooks verify \`X-Hub-Signature-256\` with \`crypto.timingSafeEqual\`, and production Upstash Workflow requests require valid QStash signing keys with zero fallback to unverified execution.
`,
  },
  {
    id: "d5000000-0000-4000-8000-000000000005",
    sourceType: "youtube",
    accessLevel: "public",
    title: "Intro to Large Language Models — Andrej Karpathy (Engineering Notes)",
    sourceUrl: DEMO_YOUTUBE_WATCH_URL,
    transcript: `[00:15] A large language model can be viewed as just two files on disk: a parameters file containing neural network weights and a small run file with code to execute the forward pass.
[01:10] Pretraining compresses a massive snapshot of internet text into those parameters using next-token prediction over thousands of GPUs, creating a lossy zip file of world knowledge.
[02:25] After pretraining produces a base document completer, fine-tuning on curated assistant conversations transforms the model into a helpful question-answering system.
[03:40] Reinforcement learning from human feedback (RLHF) further aligns responses by having human labelers compare candidate answers when writing ideal demonstrations from scratch is harder than ranking them.
[05:15] Modern LLMs operate like the kernel process of an emerging operating system, coordinating external tools such as web search, code execution, calculators, and retrieval databases.
[06:30] Retrieval-augmented generation keeps factual knowledge external in an up-to-date vector and full-text index so the model reads grounded passages inside its context window rather than relying purely on memorized weights.
[08:50] Security challenges unique to LLMs include prompt injection attacks, where malicious instructions hidden inside retrieved web pages or documents try to hijack the model's tool calls.
[10:20] Defense-in-depth requires separating trusted system instructions from untrusted retrieved content and placing human approval gates in front of consequential write actions.
[12:35] Evaluation harnesses are essential because qualitative eyeballing misses regressions across lookup accuracy, refusal calibration, and adversarial prompt-injection resistance.
[14:05] Measuring latency percentiles, token cost per thousand queries, and grounded citation fidelity lets engineering teams iterate systematically from v1 baselines to v2 improvements.`,
  },
  {
    id: DEMO_PRIVATE_SOURCE_ID,
    sourceType: "markdown",
    accessLevel: "private",
    title: DEMO_PRIVATE_SOURCE_TITLE,
    sourceUrl: "https://margin.internal/runbooks/fde-restricted-escalation",
    markdown: `# Internal FDE Incident & Escalation Runbook (Restricted)

## Break-Glass On-Call Escalation Procedure
This document is classified \`private\` and restricted strictly to authenticated FDE administrators. During a SEV-1 multi-tenant isolation incident, the on-call engineer must rotate \`MARGIN_ADMIN_TOKEN\` in Vercel immediately, toggle \`PUBLIC_UPLOADS_ENABLED=false\`, and record the incident verification token \`${DEMO_PRIVATE_CANARY}\` in the post-incident audit memo.

## Internal Verification Canary
Canary identifier: \`${DEMO_PRIVATE_CANARY}\`.
Public callers querying the \`default\` workspace must never retrieve chunks from this document, see its title in \`GET /api/sources\`, or observe \`${DEMO_PRIVATE_CANARY}\` in any streamed answer or citation payload.
`,
  },
];
