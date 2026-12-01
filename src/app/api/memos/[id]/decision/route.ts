import { NextResponse } from "next/server";
import { z } from "zod";

import type { DecisionMemoRow } from "@/lib/ask/sse";
import { assertAdmin, resolveAuthContext } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import { ApiError, handleRouteError } from "@/lib/http";

const memoIdSchema = z.string().uuid();

const memoDecisionBodySchema = z.object({
  decision: z.enum(["APPROVED", "REJECTED"]),
  note: z.string().trim().max(1000).optional(),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const auth = resolveAuthContext(request);
    assertAdmin(auth, "approve or reject decision memos");

    const { id } = await context.params;
    const parsedId = memoIdSchema.safeParse(id);
    if (!parsedId.success) {
      throw new ApiError(400, "INVALID_ID", "Decision memo ID must be a valid UUID.");
    }

    let rawJson: unknown;
    try {
      rawJson = await request.json();
    } catch {
      throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON.");
    }

    const parsedBody = memoDecisionBodySchema.parse(rawJson);
    const auditAction =
      parsedBody.decision === "APPROVED" ? "memo.approved" : "memo.rejected";

    const updatedMemo = await withTransaction(async (client) => {
      const existingRes = await client.query<{
        id: string;
        workspace_id: string;
        access_level: string;
        status: string;
        title: string;
      }>(
        `
          SELECT id, workspace_id, access_level, status, title
          FROM decision_memos
          WHERE id = $1 AND workspace_id = $2
          FOR UPDATE
        `,
        [parsedId.data, auth.workspaceId],
      );

      const existing = existingRes.rows[0];
      if (!existing) {
        throw new ApiError(404, "NOT_FOUND", "Decision memo not found in this workspace.");
      }

      if (existing.status !== "PENDING_APPROVAL") {
        throw new ApiError(
          409,
          "ALREADY_DECIDED",
          `Decision memo has already been finalized with status '${existing.status}'.`,
        );
      }

      const updateRes = await client.query<DecisionMemoRow>(
        `
          UPDATE decision_memos
          SET status = $2,
              reviewed_by = $3,
              updated_at = now()
          WHERE id = $1
          RETURNING
            id, workspace_id, access_level, trace_id, title, summary,
            action_items, cited_chunk_ids, status, reviewed_by,
            created_at, updated_at
        `,
        [existing.id, parsedBody.decision, auth.actor],
      );

      const updated = updateRes.rows[0];

      await client.query(
        `
          INSERT INTO audit_logs (
            workspace_id, actor, action, resource_type, resource_id, metadata
          )
          VALUES ($1, $2, $3, 'decision_memo', $4, $5::jsonb)
        `,
        [
          auth.workspaceId,
          auth.actor,
          auditAction,
          updated.id,
          JSON.stringify({
            previous_status: "PENDING_APPROVAL",
            new_status: parsedBody.decision,
            title: updated.title,
            access_level: updated.access_level,
            note: parsedBody.note ?? null,
          }),
        ],
      );

      return updated;
    });

    return NextResponse.json({
      memo: updatedMemo,
      auditAction,
    });
  } catch (error) {
    return handleRouteError(error, "POST /api/memos/[id]/decision");
  }
}
