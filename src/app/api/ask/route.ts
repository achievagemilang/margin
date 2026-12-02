import { z } from "zod";

import { runAgentAsk } from "@/lib/ask/agent-runner";
import { formatSseEvent, type AskSseEventMap } from "@/lib/ask/sse";
import { runWorkflowAsk } from "@/lib/ask/workflow-runner";
import { resolveAuthContext } from "@/lib/auth";
import { ApiError, handleRouteError } from "@/lib/http";
import { enforcePublicRateLimit } from "@/lib/rate-limit";

export const maxDuration = 60;

const askRequestSchema = z.object({
  query: z.string().trim().min(1, "Query must not be empty.").max(2000),
  executionMode: z.enum(["workflow", "agent"]).default("workflow"),
  retrievalMode: z.enum(["hybrid", "vector", "fts"]).default("hybrid"),
  sourceType: z.enum(["markdown", "pdf", "youtube", "github"]).optional(),
});

export async function POST(request: Request): Promise<Response> {
  let auth;
  let parsedBody;

  try {
    auth = resolveAuthContext(request);
    await enforcePublicRateLimit(request, auth, "ask");

    let rawJson: unknown;
    try {
      rawJson = await request.json();
    } catch {
      throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON.");
    }

    parsedBody = askRequestSchema.parse(rawJson);
  } catch (error) {
    return handleRouteError(error, "POST /api/ask");
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;

      const emit = <K extends keyof AskSseEventMap>(event: K, data: AskSseEventMap[K]): void => {
        if (closed) return;
        try {
          controller.enqueue(formatSseEvent(event, data));
        } catch {
          closed = true;
        }
      };

      try {
        if (parsedBody.executionMode === "agent") {
          await runAgentAsk({
            auth,
            queryText: parsedBody.query,
            retrievalMode: parsedBody.retrievalMode,
            sourceType: parsedBody.sourceType,
            emit,
          });
        } else {
          await runWorkflowAsk({
            auth,
            queryText: parsedBody.query,
            retrievalMode: parsedBody.retrievalMode,
            sourceType: parsedBody.sourceType,
            emit,
          });
        }
      } catch (error) {
        console.error("[POST /api/ask] Stream execution error:", error);
        const code = error instanceof ApiError ? error.code : "STREAM_ERROR";
        const message =
          error instanceof ApiError
            ? error.message
            : "An unexpected error occurred while processing the request.";
        emit("error", { code, message });
      } finally {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // Stream already closed by client disconnect
          }
        }
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
