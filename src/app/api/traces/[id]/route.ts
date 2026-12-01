import { NextResponse } from "next/server";
import { z } from "zod";

import { resolveAuthContext } from "@/lib/auth";
import { query } from "@/lib/db";
import { ApiError, handleRouteError } from "@/lib/http";
import type { AccessLevel, RetrievalMode } from "@/lib/retrieval";

const traceIdSchema = z.string().uuid();

interface TraceDetailRow {
  id: string;
  workspace_id: string;
  access_level: AccessLevel;
  query_text: string;
  execution_mode: "workflow" | "agent";
  retrieval_mode: RetrievalMode;
  model: string | null;
  fallback_used: boolean;
  step_count: number;
  tool_calls_count: number;
  top_similarity: number | null;
  refused: boolean;
  cache_hit: boolean;
  embedding_ms: number;
  retrieval_ms: number;
  ttft_ms: number | null;
  total_ms: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: string;
  created_at: string;
}

interface AgentStepRow {
  id: string;
  trace_id: string;
  step_number: number;
  tool_name: string;
  tool_args: Record<string, unknown>;
  tool_result_summary: string | null;
  duration_ms: number;
  status: "OK" | "ERROR" | "TIMEOUT" | "BLOCKED";
  created_at: string;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const auth = resolveAuthContext(request);
    const { id } = await context.params;
    const parsedId = traceIdSchema.safeParse(id);
    if (!parsedId.success) {
      throw new ApiError(400, "INVALID_ID", "Trace ID must be a valid UUID.");
    }

    const traceRes = await query<TraceDetailRow>(
      `
        SELECT
          id, workspace_id, access_level, query_text, execution_mode, retrieval_mode,
          model, fallback_used, step_count, tool_calls_count, top_similarity,
          refused, cache_hit, embedding_ms, retrieval_ms, ttft_ms, total_ms,
          input_tokens, output_tokens, cost_usd, created_at
        FROM query_traces
        WHERE id = $1
          AND workspace_id = $2
          AND access_level = ANY($3::text[])
      `,
      [parsedId.data, auth.workspaceId, [...auth.allowedAccessLevels]],
    );

    const trace = traceRes.rows[0];
    if (!trace) {
      throw new ApiError(404, "NOT_FOUND", "Query trace not found.");
    }

    const stepsRes = await query<AgentStepRow>(
      `
        SELECT
          id, trace_id, step_number, tool_name, tool_args,
          tool_result_summary, duration_ms, status, created_at
        FROM agent_steps
        WHERE trace_id = $1
        ORDER BY step_number ASC, created_at ASC
      `,
      [trace.id],
    );

    return NextResponse.json({
      trace: {
        ...trace,
        cost_usd: Number(trace.cost_usd),
        top_similarity: trace.top_similarity !== null ? Number(trace.top_similarity) : null,
      },
      steps: stepsRes.rows,
    });
  } catch (error) {
    return handleRouteError(error, "GET /api/traces/[id]");
  }
}
