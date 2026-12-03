import { NextResponse } from "next/server";
import { ZodError } from "zod";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers?: Record<string, string>;

  constructor(status: number, code: string, message: string, headers?: Record<string, string>) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export function jsonError(
  status: number,
  code: string,
  message: string,
  headers?: Record<string, string>,
): NextResponse {
  return NextResponse.json(
    {
      error: {
        code,
        message,
      },
    },
    { status, ...(headers ? { headers } : {}) },
  );
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return "";
}

function extractRetryAfterSeconds(message: string, fallbackSeconds: number): number {
  const retryInMatch = /retry in\s+([0-9]+(?:\.[0-9]+)?)s/i.exec(message);
  if (retryInMatch) {
    return Math.min(120, Math.max(10, Math.ceil(Number(retryInMatch[1]))));
  }
  const jsonDelayMatch = /"retryDelay"\s*:\s*"([0-9]+)s"/i.exec(message);
  if (jsonDelayMatch) {
    return Math.min(120, Math.max(10, Number(jsonDelayMatch[1])));
  }
  return fallbackSeconds;
}

/**
 * Produces a safe, user-facing summary for upstream Gemini quota/availability errors
 * without leaking raw SDK stack traces or internal payloads.
 */
export function classifyUpstreamAiError(error: unknown): {
  status: 429 | 503;
  code: "UPSTREAM_RATE_LIMITED" | "UPSTREAM_UNAVAILABLE";
  message: string;
  retryAfterSeconds: number;
} | null {
  if (!error || typeof error !== "object") {
    return null;
  }

  const status = (error as { status?: unknown }).status;
  const message = extractErrorMessage(error);

  const is429 =
    status === 429 ||
    message.includes("RESOURCE_EXHAUSTED") ||
    message.includes('"code":429');
  if (is429) {
    const retryAfterSeconds = extractRetryAfterSeconds(message, 60);
    return {
      status: 429,
      code: "UPSTREAM_RATE_LIMITED",
      message: `Upstream Gemini rate limit reached. Please wait ~${retryAfterSeconds}s and retry.`,
      retryAfterSeconds,
    };
  }

  const is503 =
    status === 503 ||
    message.includes("UNAVAILABLE") ||
    message.includes('"code":503');
  if (is503) {
    const retryAfterSeconds = extractRetryAfterSeconds(message, 15);
    return {
      status: 503,
      code: "UPSTREAM_UNAVAILABLE",
      message: `Upstream Gemini service is temporarily unavailable. Please retry in ~${retryAfterSeconds}s.`,
      retryAfterSeconds,
    };
  }

  return null;
}

export function handleRouteError(error: unknown, contextLabel?: string): NextResponse {
  if (
    error &&
    typeof error === "object" &&
    "digest" in error &&
    typeof (error as { digest?: unknown }).digest === "string" &&
    (error as { digest: string }).digest.startsWith("NEXT_")
  ) {
    throw error;
  }

  if (error instanceof ApiError) {
    return jsonError(error.status, error.code, error.message, error.headers);
  }

  if (error instanceof ZodError) {
    const summary = error.issues
      .map((issue) => {
        const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
        return `${path}${issue.message}`;
      })
      .join("; ");
    return jsonError(400, "VALIDATION_ERROR", summary || "Invalid request payload.");
  }

  const upstreamAiError = classifyUpstreamAiError(error);
  if (upstreamAiError) {
    console.warn(
      contextLabel
        ? `[${contextLabel}] Upstream AI error (${upstreamAiError.status} ${upstreamAiError.code}):`
        : `[API] Upstream AI error (${upstreamAiError.status} ${upstreamAiError.code}):`,
      extractErrorMessage(error).slice(0, 400),
    );
    return jsonError(upstreamAiError.status, upstreamAiError.code, upstreamAiError.message, {
      "Retry-After": String(upstreamAiError.retryAfterSeconds),
    });
  }

  console.error(contextLabel ? `[${contextLabel}] Unhandled error:` : "[API] Unhandled error:", error);
  return jsonError(500, "INTERNAL_ERROR", "An unexpected internal error occurred.");
}
