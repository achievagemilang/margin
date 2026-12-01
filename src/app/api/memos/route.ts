import { NextResponse } from "next/server";
import { z } from "zod";

import type { DecisionMemoRow } from "@/lib/ask/sse";
import { resolveAuthContext } from "@/lib/auth";
import { query } from "@/lib/db";
import { handleRouteError } from "@/lib/http";

const listMemosQuerySchema = z.object({
  status: z.enum(["PENDING_APPROVAL", "APPROVED", "REJECTED"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const auth = resolveAuthContext(request);
    const { searchParams } = new URL(request.url);

    const parsedQuery = listMemosQuerySchema.parse({
      status: searchParams.get("status") ?? undefined,
      limit: searchParams.get("limit") ?? undefined,
    });

    const params: unknown[] = [auth.workspaceId, [...auth.allowedAccessLevels]];
    const conditions: string[] = [
      "workspace_id = $1",
      "access_level = ANY($2::text[])",
    ];

    if (parsedQuery.status) {
      params.push(parsedQuery.status);
      conditions.push(`status = $${params.length}`);
    }

    params.push(parsedQuery.limit);
    const limitParam = `$${params.length}`;

    const result = await query<DecisionMemoRow>(
      `
        SELECT
          id, workspace_id, access_level, trace_id, title, summary,
          action_items, cited_chunk_ids, status, reviewed_by,
          created_at, updated_at
        FROM decision_memos
        WHERE ${conditions.join(" AND ")}
        ORDER BY created_at DESC
        LIMIT ${limitParam}
      `,
      params,
    );

    return NextResponse.json({
      workspaceId: auth.workspaceId,
      allowedAccessLevels: auth.allowedAccessLevels,
      memos: result.rows,
    });
  } catch (error) {
    return handleRouteError(error, "GET /api/memos");
  }
}
