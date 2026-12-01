import { startDevServer } from "@upstash/qstash";
import { Client } from "@upstash/workflow";
import { z } from "zod";

export const ingestGithubRefSchema = z.object({
  owner: z.string().regex(/^[A-Za-z0-9_.-]+$/),
  repo: z.string().regex(/^[A-Za-z0-9_.-]+$/),
  path: z.string().min(1).max(1024),
  sha: z.string().regex(/^[0-9a-f]{40}$/i),
});

export const ingestWorkflowPayloadSchema = z.object({
  sourceId: z.string().uuid(),
  workspaceId: z.string().min(1),
  sourceType: z.enum(["markdown", "pdf", "youtube", "github"]),
  github: ingestGithubRefSchema.optional(),
});

export type IngestWorkflowPayload = z.infer<typeof ingestWorkflowPayloadSchema>;

function isQstashDevMode(): boolean {
  const val = process.env.QSTASH_DEV?.trim().toLowerCase();
  return val === "true" || val === "1";
}

function getWorkflowClient(): Client {
  if (isQstashDevMode()) {
    return new Client({ devMode: true });
  }

  const token = process.env.QSTASH_TOKEN?.trim();
  if (!token) {
    throw new Error(
      "QSTASH_TOKEN is not set and QSTASH_DEV is not enabled. Set QSTASH_DEV=\"true\" for local development or configure QSTASH_TOKEN.",
    );
  }

  return new Client({
    token,
    ...(process.env.QSTASH_URL?.trim() ? { baseUrl: process.env.QSTASH_URL.trim() } : {}),
  });
}

export function getWorkflowBaseUrl(request?: Request): string {
  const explicit = process.env.UPSTASH_WORKFLOW_URL?.trim();
  if (explicit) {
    return explicit.replace(/\/+$/, "");
  }

  const vercelUrl = process.env.VERCEL_URL?.trim();
  if (vercelUrl) {
    const normalized = vercelUrl.startsWith("http") ? vercelUrl : `https://${vercelUrl}`;
    return normalized.replace(/\/+$/, "");
  }

  if (request) {
    try {
      return new URL(request.url).origin.replace(/\/+$/, "");
    } catch {
      // Fall through to localhost default
    }
  }

  return "http://127.0.0.1:3000";
}

export async function triggerIngestWorkflow(
  payload: IngestWorkflowPayload,
  request?: Request,
): Promise<{ workflowRunId: string }> {
  const validated = ingestWorkflowPayloadSchema.parse(payload);
  if (isQstashDevMode()) {
    await startDevServer();
  }
  const client = getWorkflowClient();
  const baseUrl = getWorkflowBaseUrl(request);
  const workflowUrl = `${baseUrl}/api/workflows/ingest`;

  return client.trigger({
    url: workflowUrl,
    body: validated,
    retries: 2,
  });
}
