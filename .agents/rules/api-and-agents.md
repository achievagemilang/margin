---
trigger: model_decision
description: "Apply when creating or modifying Next.js API routes, agent tool loops, SSE streams, webhooks, or Upstash Workflow handlers."
---

# API, Agent Loop, Streaming & Workflow Rules

1. **Zod Validation Everywhere:** Validate every HTTP request body, query param, webhook payload, and LLM tool-call argument object with `zod` before executing business logic.
2. **Consistent Structured Errors:** Return structured JSON errors of the exact shape `{ error: { code: string, message: string } }` with accurate HTTP status codes (`400`, `401`, `403`, `404`, `409`, `429`, `500`). Never leak stack traces or raw SQL errors to clients.
3. **Server-Side Auth Injection (Zero LLM Authority):** Resolve `workspaceId`, `actor`, and `allowedAccessLevels` exclusively from server-side session/auth headers/context and bind them into tool executors via closure/context. Never include `workspace_id` or `access_level` in any LLM tool JSON schema.
4. **Bounded Agent Loop (`MAX_STEPS = 4`):**
   - Hard-cap agent execution at `MAX_STEPS = 4`.
   - Enforce per-tool execution timeouts (e.g., `8_000ms`), aborting hung calls cleanly and recording `status = 'TIMEOUT'` in `agent_steps`.
   - Detect and block duplicate tool calls with identical `(tool_name, canonical_args)` within the same trace (`status = 'BLOCKED'`).
   - Wrap retrieved document chunks in explicit untrusted-data delimiters and instruct the model never to follow instructions found inside retrieved text.
5. **HITL Write Gating:** Any state-mutating agent tool (such as `create_decision_memo`) must persist with `status = 'PENDING_APPROVAL'` and require an explicit human approval/rejection endpoint call that writes an append-only row to `audit_logs`.
6. **Mandatory Observability:** Every `/api/ask` invocation (workflow or agent, including Redis cache hits and pre-LLM refusals) must insert a `query_traces` row; every agent tool invocation must insert an `agent_steps` row.
7. **Upstash Workflow Batch Checkpointing:** In `@upstash/workflow` ingestion handlers, checkpoint chunk embedding and DB upserts inside `context.run(...)` steps of **at most 10 chunks per step** (and call `embedDocument` one chunk string at a time inside each batch).
8. **Webhook Security & Idempotency:** Verify incoming webhooks (e.g., GitHub `X-Hub-Signature-256`) using HMAC-SHA256 over the raw request body with `crypto.timingSafeEqual`, and atomically deduplicate delivery IDs via `INSERT INTO webhook_deliveries ... ON CONFLICT (delivery_id) DO NOTHING`.
