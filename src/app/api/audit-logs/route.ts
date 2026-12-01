import { NextResponse } from "next/server";
import { z } from "zod";

import { assertAdmin, resolveAuthContext } from "@/lib/auth";
import { query } from "@/lib/db";
import { handleRouteError } from "@/lib/http";

const listAuditLogsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  action: z.string().trim().min(1).max(100).optional(),
});

interface AuditLogRow {
  id: string;
  workspace_id: string;
  actor: string;
  action: string;
  resource_type: string;
  resource_id: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

/**
 * Strictly admin-only append-only audit log feed scoped to `auth.workspaceId`.
 * Also serves as the fail-closed verification endpoint for the UI Admin toggle
 * (`401` on invalid token, `403` on missing token, `200` on valid admin).
 */
export async function GET(request: Request): Promise<NextResponse> {
  try {
    const auth = resolveAuthContext(request);
    assertAdmin(auth, "view audit logs");

    const { searchParams } = new URL(request.url);
    const parsed = listAuditLogsQuerySchema.parse({
      limit: searchParams.get("limit") ?? undefined,
      action: searchParams.get("action") ?? undefined,
    });

    const params: unknown[] = [auth.workspaceId];
    const conditions: string[] = ["workspace_id = $1"];

    if (parsed.action) {
      params.push(parsed.action);
      conditions.push(`action = $${params.length}`);
    }

    params.push(parsed.limit);
    const limitParam = `$${params.length}`;

    const result = await query<AuditLogRow>(
      `
        SELECT
          id, workspace_id, actor, action, resource_type, resource_id, metadata, created_at
        FROM audit_logs
        WHERE ${conditions.join(" AND ")}
        ORDER BY created_at DESC
        LIMIT ${limitParam}
      `,
      params,
    );

    return NextResponse.json({
      workspaceId: auth.workspaceId,
      actor: auth.actor,
      logs: result.rows,
    });
  } catch (error) {
    return handleRouteError(error, "GET /api/audit-logs");
  }
}
