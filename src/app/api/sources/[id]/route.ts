import { NextResponse } from "next/server";
import { z } from "zod";

import { assertAdmin, resolveAuthContext } from "@/lib/auth";
import { query, withTransaction } from "@/lib/db";
import { ApiError, handleRouteError } from "@/lib/http";
import type { AccessLevel } from "@/lib/retrieval";

const sourceIdSchema = z.string().uuid();

interface SourceRow {
  id: string;
  workspace_id: string;
  access_level: AccessLevel;
  title: string;
  source_type: "markdown" | "pdf" | "youtube" | "github";
  source_url: string | null;
  content_hash: string;
  status: "PENDING" | "FETCHING" | "CHUNKING" | "EMBEDDING" | "INDEXED" | "FAILED";
  chunks_total: number;
  chunks_embedded: number;
  chunks_skipped: number;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

interface ChunkSummaryRow {
  id: string;
  chunk_index: number;
  locator: string;
  content: string;
  content_hash: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const auth = resolveAuthContext(request);
    const { id } = await context.params;
    const parsedId = sourceIdSchema.safeParse(id);
    if (!parsedId.success) {
      throw new ApiError(400, "INVALID_ID", "Source ID must be a valid UUID.");
    }

    const result = await query<SourceRow>(
      `
        SELECT
          id, workspace_id, access_level, title, source_type, source_url,
          content_hash, status, chunks_total, chunks_embedded, chunks_skipped,
          error_message, created_at, updated_at
        FROM sources
        WHERE id = $1
          AND workspace_id = $2
          AND access_level = ANY($3::text[])
      `,
      [parsedId.data, auth.workspaceId, [...auth.allowedAccessLevels]],
    );

    const source = result.rows[0];
    if (!source) {
      throw new ApiError(404, "NOT_FOUND", "Source not found.");
    }

    const { searchParams } = new URL(request.url);
    const includeChunks = searchParams.get("include_chunks") === "true";

    if (!includeChunks) {
      return NextResponse.json({ source });
    }

    const chunksResult = await query<ChunkSummaryRow>(
      `
        SELECT id, chunk_index, locator, content, content_hash, metadata, created_at
        FROM chunks
        WHERE source_id = $1
          AND workspace_id = $2
          AND access_level = ANY($3::text[])
        ORDER BY chunk_index ASC
      `,
      [source.id, auth.workspaceId, [...auth.allowedAccessLevels]],
    );

    return NextResponse.json({
      source,
      chunks: chunksResult.rows,
    });
  } catch (error) {
    return handleRouteError(error, "GET /api/sources/[id]");
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const auth = resolveAuthContext(request);
    assertAdmin(auth, "delete sources");

    const { id } = await context.params;
    const parsedId = sourceIdSchema.safeParse(id);
    if (!parsedId.success) {
      throw new ApiError(400, "INVALID_ID", "Source ID must be a valid UUID.");
    }

    const deleted = await withTransaction(async (client) => {
      const delResult = await client.query<{
        id: string;
        title: string;
        source_type: string;
        access_level: AccessLevel;
      }>(
        `
          DELETE FROM sources
          WHERE id = $1
            AND workspace_id = $2
            AND access_level = ANY($3::text[])
          RETURNING id, title, source_type, access_level
        `,
        [parsedId.data, auth.workspaceId, [...auth.allowedAccessLevels]],
      );

      const row = delResult.rows[0];
      if (!row) {
        return null;
      }

      await client.query(
        `
          INSERT INTO audit_logs (
            workspace_id, actor, action, resource_type, resource_id, metadata
          )
          VALUES ($1, $2, 'source.deleted', 'source', $3, $4::jsonb)
        `,
        [
          auth.workspaceId,
          auth.actor,
          row.id,
          JSON.stringify({
            title: row.title,
            source_type: row.source_type,
            access_level: row.access_level,
          }),
        ],
      );

      return row;
    });

    if (!deleted) {
      throw new ApiError(404, "NOT_FOUND", "Source not found.");
    }

    return NextResponse.json({
      deleted: true,
      id: deleted.id,
    });
  } catch (error) {
    return handleRouteError(error, "DELETE /api/sources/[id]");
  }
}
