import { Receiver, startDevServer } from "@upstash/qstash";
import { Client } from "@upstash/workflow";
import type { NextResponse } from "next/server";
import { z } from "zod";

import { jsonError } from "./http";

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

export const evalWorkflowCellSchema = z.object({
  evalRunId: z.string().uuid(),
  executionMode: z.enum(["workflow", "agent"]),
  retrievalMode: z.enum(["hybrid", "vector", "fts"]),
});

export const evalWorkflowPayloadSchema = z.object({
  workspaceId: z.string().min(1).max(80),
  label: z.string().trim().min(1).max(80),
  actor: z.string().trim().min(1).max(80),
  auditWorkspaceId: z.string().trim().min(1).max(80),
  concurrency: z.number().int().min(1).max(2).default(2),
  cells: z.array(evalWorkflowCellSchema).min(1).max(6),
});

export type EvalWorkflowCell = z.infer<typeof evalWorkflowCellSchema>;
export type EvalWorkflowPayload = z.infer<typeof evalWorkflowPayloadSchema>;

/**
 * Returns true only for local development when QSTASH_DEV is explicitly enabled.
 * Always returns false in Vercel production (`VERCEL_ENV === "production"`) so
 * an accidental QSTASH_DEV=true env var can never disable signature verification.
 */
export function isQstashDevMode(): boolean {
  if (process.env.VERCEL_ENV?.trim().toLowerCase() === "production") {
    return false;
  }
  const val = process.env.QSTASH_DEV?.trim().toLowerCase();
  return val === "true" || val === "1";
}

export function hasQstashSigningKeys(): boolean {
  return Boolean(
    process.env.QSTASH_CURRENT_SIGNING_KEY?.trim() &&
      process.env.QSTASH_NEXT_SIGNING_KEY?.trim(),
  );
}

/**
 * Strictly enforces QStash signature verification when QSTASH_DEV is disabled.
 * Prevents @upstash/workflow from silently falling back to `verification: "none"`
 * if signing keys are missing, and returns clean 401/500 JSON responses.
 */
export async function verifyProductionQstashRequest(
  request: Request,
): Promise<NextResponse | null> {
  if (isQstashDevMode()) {
    return null;
  }

  const currentSigningKey = process.env.QSTASH_CURRENT_SIGNING_KEY?.trim() ?? "";
  const nextSigningKey = process.env.QSTASH_NEXT_SIGNING_KEY?.trim() ?? "";

  if (!currentSigningKey || !nextSigningKey) {
    console.error(
      "[workflow] Missing QSTASH_CURRENT_SIGNING_KEY or QSTASH_NEXT_SIGNING_KEY while QSTASH_DEV is disabled.",
    );
    return jsonError(
      500,
      "WORKFLOW_MISCONFIGURED",
      "QStash signing keys are not configured for production workflow verification.",
    );
  }

  const signature = request.headers.get("upstash-signature")?.trim() ?? "";
  if (!signature) {
    return jsonError(401, "INVALID_SIGNATURE", "Missing Upstash-Signature header.");
  }

  try {
    const rawBody = await request.clone().text();
    const receiver = new Receiver({ currentSigningKey, nextSigningKey });
    const isValid = await receiver.verify({
      signature,
      body: rawBody,
    });
    if (!isValid) {
      return jsonError(401, "INVALID_SIGNATURE", "Invalid Upstash-Signature header.");
    }
    return null;
  } catch {
    return jsonError(401, "INVALID_SIGNATURE", "Invalid Upstash-Signature header.");
  }
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withScheme.replace(/\/+$/, "");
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

/**
 * Returns the explicitly configured or Vercel public production base URL (without trailing slashes)
 * so Upstash Workflow callbacks never target a protected Vercel preview deployment URL.
 */
export function getConfiguredWorkflowBaseUrl(): string | undefined {
  const upstashWorkflowUrl = process.env.UPSTASH_WORKFLOW_URL?.trim();
  if (upstashWorkflowUrl) {
    return normalizeBaseUrl(upstashWorkflowUrl);
  }

  const appBaseUrl = process.env.APP_BASE_URL?.trim();
  if (appBaseUrl) {
    return normalizeBaseUrl(appBaseUrl);
  }

  const vercelProdUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (vercelProdUrl) {
    return normalizeBaseUrl(vercelProdUrl);
  }

  return undefined;
}

export function getWorkflowBaseUrl(request?: Request): string {
  const configured = getConfiguredWorkflowBaseUrl();
  if (configured) {
    return configured;
  }

  const vercelUrl = process.env.VERCEL_URL?.trim();
  if (vercelUrl) {
    return normalizeBaseUrl(vercelUrl);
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

export async function triggerEvalWorkflow(
  payload: EvalWorkflowPayload,
  request?: Request,
): Promise<{ workflowRunId: string }> {
  const validated = evalWorkflowPayloadSchema.parse(payload);
  if (isQstashDevMode()) {
    await startDevServer();
  }
  const client = getWorkflowClient();
  const baseUrl = getWorkflowBaseUrl(request);
  const workflowUrl = `${baseUrl}/api/workflows/eval`;

  return client.trigger({
    url: workflowUrl,
    body: validated,
    retries: 3,
  });
}
