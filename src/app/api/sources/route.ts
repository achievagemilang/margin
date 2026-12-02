import { createHash } from "node:crypto";

import { NextResponse } from "next/server";
import { z } from "zod";

import { assertCanWriteAccessLevel, resolveAuthContext } from "@/lib/auth";
import { normalizeYoutubeUrl } from "@/lib/chunkers/youtube";
import { query, withTransaction } from "@/lib/db";
import { ApiError, handleRouteError } from "@/lib/http";
import { enforcePublicRateLimit } from "@/lib/rate-limit";
import type { AccessLevel } from "@/lib/retrieval";
import { triggerIngestWorkflow } from "@/lib/workflow";

export const maxDuration = 60;

export const MAX_PDF_BYTES = 4 * 1024 * 1024; // 4 MB (fits within Vercel Hobby 4.5 MB limit)
const MAX_TEXT_BYTES = 4 * 1024 * 1024;

const SOURCE_TYPES = ["markdown", "pdf", "youtube", "github"] as const;
const SOURCE_STATUSES = [
  "PENDING",
  "FETCHING",
  "CHUNKING",
  "EMBEDDING",
  "INDEXED",
  "FAILED",
] as const;

const listSourcesQuerySchema = z.object({
  source_type: z.enum(SOURCE_TYPES).optional(),
  status: z.enum(SOURCE_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const jsonSourceSchema = z.discriminatedUnion("source_type", [
  z.object({
    source_id: z.string().uuid().optional(),
    title: z.string().trim().min(1).max(200),
    source_type: z.literal("markdown"),
    access_level: z.enum(["public", "private"]).default("public"),
    content: z.string().min(1),
    source_url: z.string().url().optional(),
  }),
  z.object({
    source_id: z.string().uuid().optional(),
    title: z.string().trim().min(1).max(200),
    source_type: z.literal("youtube"),
    access_level: z.enum(["public", "private"]).default("public"),
    source_url: z.string().trim().url().optional(),
    transcript: z.string().trim().min(1).optional(),
  }),
]);

const multipartFieldsSchema = z.object({
  source_id: z.string().uuid().optional(),
  title: z.string().trim().min(1).max(200),
  source_type: z.enum(["pdf", "markdown", "youtube"]).default("pdf"),
  access_level: z.enum(["public", "private"]).default("public"),
  content: z.string().optional(),
  source_url: z.string().trim().url().optional(),
  transcript: z.string().trim().optional(),
});

interface SourceRow {
  id: string;
  workspace_id: string;
  access_level: AccessLevel;
  title: string;
  source_type: "markdown" | "pdf" | "youtube" | "github";
  source_url: string | null;
  content_hash: string;
  status: (typeof SOURCE_STATUSES)[number];
  chunks_total: number;
  chunks_embedded: number;
  chunks_skipped: number;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function readOptionalFormString(formData: FormData, key: string): string | undefined {
  const val = formData.get(key);
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const auth = resolveAuthContext(request);
    const { searchParams } = new URL(request.url);
    const parsedQuery = listSourcesQuerySchema.parse({
      source_type: searchParams.get("source_type") ?? undefined,
      status: searchParams.get("status") ?? undefined,
      limit: searchParams.get("limit") ?? undefined,
    });

    const params: unknown[] = [auth.workspaceId, [...auth.allowedAccessLevels]];
    const conditions: string[] = [
      "workspace_id = $1",
      "access_level = ANY($2::text[])",
    ];

    if (parsedQuery.source_type) {
      params.push(parsedQuery.source_type);
      conditions.push(`source_type = $${params.length}`);
    }

    if (parsedQuery.status) {
      params.push(parsedQuery.status);
      conditions.push(`status = $${params.length}`);
    }

    params.push(parsedQuery.limit);
    const limitParam = `$${params.length}`;

    const result = await query<SourceRow>(
      `
        SELECT
          id, workspace_id, access_level, title, source_type, source_url,
          content_hash, status, chunks_total, chunks_embedded, chunks_skipped,
          error_message, created_at, updated_at
        FROM sources
        WHERE ${conditions.join(" AND ")}
        ORDER BY updated_at DESC
        LIMIT ${limitParam}
      `,
      params,
    );

    return NextResponse.json({
      workspaceId: auth.workspaceId,
      allowedAccessLevels: auth.allowedAccessLevels,
      sources: result.rows,
    });
  } catch (error) {
    return handleRouteError(error, "GET /api/sources");
  }
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const auth = resolveAuthContext(request);

    const publicUploadsEnabled =
      (process.env.PUBLIC_UPLOADS_ENABLED ?? "true").trim().toLowerCase() !== "false";
    if (!publicUploadsEnabled && !auth.isAdmin) {
      throw new ApiError(
        403,
        "PUBLIC_UPLOADS_DISABLED",
        "Public uploads are currently disabled. Authenticate with an admin token to ingest sources.",
      );
    }

    await enforcePublicRateLimit(request, auth, "sources");

    const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";

    let requestedSourceId: string | undefined;
    let title: string;
    let sourceType: "markdown" | "pdf" | "youtube";
    let accessLevel: AccessLevel;
    let sourceUrl: string | null = null;
    let rawText: string | null = null;
    let rawBytes: Buffer | null = null;
    let contentHash: string;

    if (contentType.includes("multipart/form-data")) {
      const formData = await request.formData();
      const fileEntry = formData.get("file");
      const file = fileEntry instanceof File ? fileEntry : null;

      const parsedFields = multipartFieldsSchema.parse({
        source_id: readOptionalFormString(formData, "source_id"),
        title:
          readOptionalFormString(formData, "title") ??
          (file?.name ? file.name.replace(/\.[^.]+$/, "") : undefined),
        source_type: readOptionalFormString(formData, "source_type") ?? "pdf",
        access_level: readOptionalFormString(formData, "access_level") ?? "public",
        content: readOptionalFormString(formData, "content"),
        source_url: readOptionalFormString(formData, "source_url"),
        transcript: readOptionalFormString(formData, "transcript"),
      });

      requestedSourceId = parsedFields.source_id;
      title = parsedFields.title;
      sourceType = parsedFields.source_type;
      accessLevel = parsedFields.access_level;

      if (sourceType === "pdf") {
        if (!file) {
          throw new ApiError(400, "MISSING_FILE", "A PDF file field (`file`) is required.");
        }
        if (file.size === 0) {
          throw new ApiError(400, "EMPTY_FILE", "Uploaded PDF file is empty.");
        }
        if (file.size > MAX_PDF_BYTES) {
          throw new ApiError(
            413,
            "PAYLOAD_TOO_LARGE",
            `PDF exceeds the maximum allowed size of ${MAX_PDF_BYTES / (1024 * 1024)} MB.`,
          );
        }

        const arrayBuffer = await file.arrayBuffer();
        rawBytes = Buffer.from(arrayBuffer);
        if (rawBytes.byteLength > MAX_PDF_BYTES) {
          throw new ApiError(
            413,
            "PAYLOAD_TOO_LARGE",
            `PDF exceeds the maximum allowed size of ${MAX_PDF_BYTES / (1024 * 1024)} MB.`,
          );
        }
        contentHash = sha256Hex(rawBytes);
      } else if (sourceType === "markdown") {
        const text = parsedFields.content ?? (file ? await file.text() : "");
        if (!text.trim()) {
          throw new ApiError(400, "VALIDATION_ERROR", "Markdown content is required.");
        }
        if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
          throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Markdown payload exceeds 4 MB limit.");
        }
        rawText = text;
        sourceUrl = parsedFields.source_url ?? null;
        contentHash = sha256Hex(text.trim());
      } else {
        // youtube via multipart
        const transcript = parsedFields.transcript ?? null;
        const normalizedUrl = parsedFields.source_url
          ? normalizeYoutubeUrl(parsedFields.source_url)
          : null;
        if (parsedFields.source_url && !normalizedUrl) {
          throw new ApiError(400, "INVALID_YOUTUBE_URL", "Invalid YouTube video URL.");
        }
        if (!normalizedUrl && !transcript) {
          throw new ApiError(
            400,
            "VALIDATION_ERROR",
            "YouTube sources require a valid `source_url` and/or pasted `transcript`.",
          );
        }
        sourceUrl = normalizedUrl;
        rawText = transcript;
        contentHash = sha256Hex(`${normalizedUrl ?? ""}\n${transcript ?? ""}`);
      }
    } else {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON or multipart/form-data.");
      }

      const parsed = jsonSourceSchema.parse(body);
      requestedSourceId = parsed.source_id;
      title = parsed.title;
      sourceType = parsed.source_type;
      accessLevel = parsed.access_level;

      if (parsed.source_type === "markdown") {
        if (Buffer.byteLength(parsed.content, "utf8") > MAX_TEXT_BYTES) {
          throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Markdown payload exceeds 4 MB limit.");
        }
        rawText = parsed.content;
        sourceUrl = parsed.source_url ?? null;
        contentHash = sha256Hex(parsed.content.trim());
      } else {
        const normalizedUrl = parsed.source_url ? normalizeYoutubeUrl(parsed.source_url) : null;
        if (parsed.source_url && !normalizedUrl) {
          throw new ApiError(400, "INVALID_YOUTUBE_URL", "Invalid YouTube video URL.");
        }
        if (!normalizedUrl && !parsed.transcript) {
          throw new ApiError(
            400,
            "VALIDATION_ERROR",
            "YouTube sources require a valid `source_url` and/or pasted `transcript`.",
          );
        }
        sourceUrl = normalizedUrl;
        rawText = parsed.transcript ?? null;
        contentHash = sha256Hex(`${normalizedUrl ?? ""}\n${rawText ?? ""}`);
      }
    }

    assertCanWriteAccessLevel(auth, accessLevel);

    // Resolve existing source for idempotent re-upload (by ID or by (workspace_id, title, source_type))
    let existingSourceId: string | null = null;
    if (requestedSourceId) {
      const existing = await query<{
        id: string;
        access_level: AccessLevel;
        source_type: string;
      }>(
        `SELECT id, access_level, source_type FROM sources WHERE id = $1 AND workspace_id = $2`,
        [requestedSourceId, auth.workspaceId],
      );
      const row = existing.rows[0];
      if (!row) {
        throw new ApiError(404, "NOT_FOUND", "Target source_id not found in this workspace.");
      }
      if (row.access_level === "private" && !auth.isAdmin) {
        throw new ApiError(403, "FORBIDDEN", "Admin authentication is required to modify private sources.");
      }
      if (row.source_type !== sourceType) {
        throw new ApiError(
          409,
          "SOURCE_TYPE_MISMATCH",
          `Cannot re-upload source_type '${sourceType}' onto existing '${row.source_type}' source.`,
        );
      }
      existingSourceId = row.id;
    } else {
      const existingByTitle = await query<{ id: string; access_level: AccessLevel }>(
        `
          SELECT id, access_level
          FROM sources
          WHERE workspace_id = $1 AND title = $2 AND source_type = $3
          ORDER BY updated_at DESC
          LIMIT 1
        `,
        [auth.workspaceId, title, sourceType],
      );
      const matched = existingByTitle.rows[0];
      if (matched) {
        if (matched.access_level === "private" && !auth.isAdmin) {
          throw new ApiError(
            403,
            "FORBIDDEN",
            "A private source with this title already exists; admin authentication is required to update it.",
          );
        }
        existingSourceId = matched.id;
      }
    }

    const source = await withTransaction(async (client) => {
      let sourceRow: SourceRow;
      if (existingSourceId) {
        const updated = await client.query<SourceRow>(
          `
            UPDATE sources
            SET title = $2,
                access_level = $3,
                source_url = COALESCE($4, source_url),
                content_hash = $5,
                status = 'PENDING',
                error_message = NULL,
                updated_at = now()
            WHERE id = $1
            RETURNING
              id, workspace_id, access_level, title, source_type, source_url,
              content_hash, status, chunks_total, chunks_embedded, chunks_skipped,
              error_message, created_at, updated_at
          `,
          [existingSourceId, title, accessLevel, sourceUrl, contentHash],
        );
        sourceRow = updated.rows[0];
      } else {
        const inserted = await client.query<SourceRow>(
          `
            INSERT INTO sources (
              workspace_id, access_level, title, source_type, source_url, content_hash, status
            )
            VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')
            RETURNING
              id, workspace_id, access_level, title, source_type, source_url,
              content_hash, status, chunks_total, chunks_embedded, chunks_skipped,
              error_message, created_at, updated_at
          `,
          [auth.workspaceId, accessLevel, title, sourceType, sourceUrl, contentHash],
        );
        sourceRow = inserted.rows[0];
      }

      await client.query(
        `
          INSERT INTO source_ingestion_payloads (source_id, raw_text, raw_bytes, updated_at)
          VALUES ($1, $2, $3, now())
          ON CONFLICT (source_id) DO UPDATE SET
            raw_text = EXCLUDED.raw_text,
            raw_bytes = EXCLUDED.raw_bytes,
            updated_at = now()
        `,
        [sourceRow.id, rawText, rawBytes],
      );

      return sourceRow;
    });

    try {
      const { workflowRunId } = await triggerIngestWorkflow(
        {
          sourceId: source.id,
          workspaceId: source.workspace_id,
          sourceType,
        },
        request,
      );

      return NextResponse.json(
        {
          source,
          workflowRunId,
        },
        { status: 202 },
      );
    } catch (triggerError) {
      await withTransaction(async (client) => {
        await client.query(
          `
            UPDATE sources
            SET status = 'FAILED',
                error_message = 'Failed to enqueue ingestion workflow.',
                updated_at = now()
            WHERE id = $1
          `,
          [source.id],
        );
        await client.query(`DELETE FROM source_ingestion_payloads WHERE source_id = $1`, [
          source.id,
        ]);
      });
      throw triggerError;
    }
  } catch (error) {
    return handleRouteError(error, "POST /api/sources");
  }
}
