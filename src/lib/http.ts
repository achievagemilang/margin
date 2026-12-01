import { NextResponse } from "next/server";
import { ZodError } from "zod";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export function jsonError(status: number, code: string, message: string): NextResponse {
  return NextResponse.json(
    {
      error: {
        code,
        message,
      },
    },
    { status },
  );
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
    return jsonError(error.status, error.code, error.message);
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

  console.error(contextLabel ? `[${contextLabel}] Unhandled error:` : "[API] Unhandled error:", error);
  return jsonError(500, "INTERNAL_ERROR", "An unexpected internal error occurred.");
}
