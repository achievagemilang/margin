import { createHmac, timingSafeEqual } from "node:crypto";

import { NextResponse } from "next/server";
import { z } from "zod";

import { DEFAULT_WORKSPACE_ID, WORKSPACE_ID_REGEX } from "@/lib/auth";
import { query, withTransaction } from "@/lib/db";
import { ApiError, handleRouteError } from "@/lib/http";
import type { AccessLevel } from "@/lib/retrieval";
import { triggerIngestWorkflow } from "@/lib/workflow";

export const maxDuration = 60;

const ZERO_SHA_REGEX = /^0{40}$/;
const FULL_NAME_REGEX = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

const githubCommitSchema = z.object({
  id: z.string().optional(),
  added: z.array(z.string()).default([]),
  modified: z.array(z.string()).default([]),
  removed: z.array(z.string()).default([]),
});

const githubPushPayloadSchema = z.object({
  ref: z.string().min(1),
  after: z.string().regex(/^[0-9a-f]{40}$/i),
  deleted: z.boolean().optional().default(false),
  repository: z.object({
    full_name: z.string().regex(FULL_NAME_REGEX),
    private: z.boolean().optional().default(false),
    default_branch: z.string().min(1),
  }),
  commits: z.array(githubCommitSchema).default([]),
});

function verifyGitHubSignature(rawBody: string, signatureHeader: string | null, secret: string): boolean {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }

  const expectedHex = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const expectedBuf = Buffer.from(`sha256=${expectedHex}`, "utf8");
  const providedBuf = Buffer.from(signatureHeader, "utf8");

  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }

  return timingSafeEqual(expectedBuf, providedBuf);
}

function isSafeMarkdownPath(filePath: string): boolean {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\\") || /[\u0000-\u001f]/.test(trimmed)) {
    return false;
  }
  if (!/\.(md|mdx)$/i.test(trimmed)) {
    return false;
  }
  const segments = trimmed.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

function resolveWebhookWorkspaceId(): string {
  const configured = process.env.GITHUB_WEBHOOK_WORKSPACE_ID?.trim();
  if (configured && WORKSPACE_ID_REGEX.test(configured)) {
    return configured;
  }
  return DEFAULT_WORKSPACE_ID;
}

function resolveWebhookAccessLevel(isPrivateRepo: boolean): AccessLevel {
  if (isPrivateRepo) {
    return "private";
  }
  return process.env.GITHUB_WEBHOOK_ACCESS_LEVEL?.trim().toLowerCase() === "private"
    ? "private"
    : "public";
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    // 1. Read raw body BEFORE any JSON parsing for HMAC-SHA256 verification.
    const rawBody = await request.text();

    const secret = process.env.GITHUB_WEBHOOK_SECRET?.trim() ?? "";
    const signatureHeader = request.headers.get("x-hub-signature-256");
    if (!secret || !verifyGitHubSignature(rawBody, signatureHeader, secret)) {
      throw new ApiError(401, "INVALID_SIGNATURE", "Invalid or missing GitHub webhook signature.");
    }

    const event = (request.headers.get("x-github-event") ?? "").trim().toLowerCase();
    if (event === "ping") {
      return NextResponse.json({ ok: true, event: "ping" });
    }

    const deliveryId = request.headers.get("x-github-delivery")?.trim() ?? "";
    if (!deliveryId) {
      throw new ApiError(400, "MISSING_DELIVERY_ID", "Missing x-github-delivery header.");
    }

    // 2. Atomic delivery deduplication via webhook_deliveries PK.
    const dedupResult = await query<{ delivery_id: string }>(
      `
        INSERT INTO webhook_deliveries (delivery_id, provider, status)
        VALUES ($1, 'github', 'accepted')
        ON CONFLICT (delivery_id) DO NOTHING
        RETURNING delivery_id
      `,
      [deliveryId],
    );

    if (dedupResult.rowCount === 0) {
      return NextResponse.json({
        ok: true,
        deduplicated: true,
        deliveryId,
      });
    }

    if (event !== "push") {
      return NextResponse.json({
        ok: true,
        deduplicated: false,
        ignored: true,
        reason: `Unsupported event '${event || "unknown"}'.`,
        deliveryId,
      });
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawBody);
    } catch {
      throw new ApiError(400, "INVALID_JSON", "Webhook body is not valid JSON.");
    }

    const payload = githubPushPayloadSchema.parse(rawJson);

    // 3. Ignore branch deletions and non-default branches.
    if (payload.deleted || ZERO_SHA_REGEX.test(payload.after)) {
      return NextResponse.json({
        ok: true,
        deduplicated: false,
        ignored: true,
        reason: "Branch deletion event ignored.",
        deliveryId,
      });
    }

    const targetBranch =
      process.env.GITHUB_WEBHOOK_BRANCH?.trim() || payload.repository.default_branch;
    const expectedRef = `refs/heads/${targetBranch}`;
    if (payload.ref !== expectedRef) {
      return NextResponse.json({
        ok: true,
        deduplicated: false,
        ignored: true,
        reason: `Ref '${payload.ref}' does not match target branch '${expectedRef}'.`,
        deliveryId,
      });
    }

    // 4. Chronological net-state reconciliation across commits for .md / .mdx files.
    const netActions = new Map<string, "upsert" | "delete">();
    for (const commit of payload.commits) {
      for (const filePath of commit.added) {
        if (isSafeMarkdownPath(filePath)) {
          netActions.set(filePath.trim(), "upsert");
        }
      }
      for (const filePath of commit.modified) {
        if (isSafeMarkdownPath(filePath)) {
          netActions.set(filePath.trim(), "upsert");
        }
      }
      for (const filePath of commit.removed) {
        if (isSafeMarkdownPath(filePath)) {
          netActions.set(filePath.trim(), "delete");
        }
      }
    }

    const fullNameMatch = payload.repository.full_name.match(FULL_NAME_REGEX);
    if (!fullNameMatch) {
      throw new ApiError(400, "INVALID_REPOSITORY", "Invalid repository full_name.");
    }
    const [, owner, repo] = fullNameMatch;

    const workspaceId = resolveWebhookWorkspaceId();
    const accessLevel = resolveWebhookAccessLevel(payload.repository.private);

    const enqueued: Array<{ sourceId: string; path: string; workflowRunId: string }> = [];
    const deleted: Array<{ sourceId: string; path: string }> = [];

    for (const [filePath, action] of netActions.entries()) {
      const canonicalSourceUrl = `github://${owner}/${repo}/${filePath}`;
      const title = `${repo}/${filePath}`;

      if (action === "delete") {
        const removedRow = await withTransaction(async (client) => {
          const delRes = await client.query<{ id: string; title: string }>(
            `
              DELETE FROM sources
              WHERE workspace_id = $1
                AND source_type = 'github'
                AND source_url = $2
              RETURNING id, title
            `,
            [workspaceId, canonicalSourceUrl],
          );

          const row = delRes.rows[0];
          if (!row) return null;

          await client.query(
            `
              INSERT INTO audit_logs (
                workspace_id, actor, action, resource_type, resource_id, metadata
              )
              VALUES ($1, 'github-webhook', 'github.source_deleted', 'source', $2, $3::jsonb)
            `,
            [
              workspaceId,
              row.id,
              JSON.stringify({
                delivery_id: deliveryId,
                repository: payload.repository.full_name,
                path: filePath,
                sha: payload.after,
                source_url: canonicalSourceUrl,
              }),
            ],
          );

          return row;
        });

        if (removedRow) {
          deleted.push({ sourceId: removedRow.id, path: filePath });
        }
        continue;
      }

      // action === "upsert"
      const sourceId = await withTransaction(async (client) => {
        const existingRes = await client.query<{ id: string }>(
          `
            SELECT id
            FROM sources
            WHERE workspace_id = $1
              AND source_type = 'github'
              AND source_url = $2
            LIMIT 1
          `,
          [workspaceId, canonicalSourceUrl],
        );

        let id: string;
        if (existingRes.rows[0]) {
          id = existingRes.rows[0].id;
          await client.query(
            `
              UPDATE sources
              SET title = $2,
                  access_level = $3,
                  content_hash = $4,
                  status = 'PENDING',
                  error_message = NULL,
                  updated_at = now()
              WHERE id = $1
            `,
            [id, title, accessLevel, payload.after],
          );
        } else {
          const insertRes = await client.query<{ id: string }>(
            `
              INSERT INTO sources (
                workspace_id, access_level, title, source_type, source_url, content_hash, status
              )
              VALUES ($1, $2, $3, 'github', $4, $5, 'PENDING')
              RETURNING id
            `,
            [workspaceId, accessLevel, title, canonicalSourceUrl, payload.after],
          );
          id = insertRes.rows[0].id;
        }

        await client.query(
          `
            INSERT INTO audit_logs (
              workspace_id, actor, action, resource_type, resource_id, metadata
            )
            VALUES ($1, 'github-webhook', 'github.source_enqueued', 'source', $2, $3::jsonb)
          `,
          [
            workspaceId,
            id,
            JSON.stringify({
              delivery_id: deliveryId,
              repository: payload.repository.full_name,
              path: filePath,
              sha: payload.after,
              access_level: accessLevel,
              source_url: canonicalSourceUrl,
            }),
          ],
        );

        return id;
      });

      const { workflowRunId } = await triggerIngestWorkflow(
        {
          sourceId,
          workspaceId,
          sourceType: "github",
          github: {
            owner,
            repo,
            path: filePath,
            sha: payload.after,
          },
        },
        request,
      );

      enqueued.push({ sourceId, path: filePath, workflowRunId });
    }

    return NextResponse.json({
      ok: true,
      deduplicated: false,
      deliveryId,
      enqueued,
      deleted,
    });
  } catch (error) {
    return handleRouteError(error, "POST /api/webhooks/github");
  }
}
