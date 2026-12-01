import { createHash, timingSafeEqual } from "node:crypto";

import { ApiError } from "./http";
import type { AccessLevel } from "./retrieval";

export const DEFAULT_WORKSPACE_ID = "default";
export const WORKSPACE_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export interface AuthContext {
  readonly workspaceId: string;
  readonly allowedAccessLevels: readonly AccessLevel[];
  readonly actor: "admin" | "public-user";
  readonly isAdmin: boolean;
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const providedDigest = sha256Digest(provided);
  const expectedDigest = sha256Digest(expected);
  return (
    providedDigest.length === expectedDigest.length &&
    timingSafeEqual(providedDigest, expectedDigest)
  );
}

function extractProvidedToken(headers: Headers): { hasTokenHeader: boolean; token: string } {
  const authHeader = headers.get("authorization");
  if (authHeader !== null) {
    const trimmed = authHeader.trim();
    const bearerMatch = trimmed.match(/^Bearer\s+(.+)$/i);
    return {
      hasTokenHeader: true,
      token: bearerMatch ? bearerMatch[1].trim() : "",
    };
  }

  const adminHeader = headers.get("x-margin-admin-token");
  if (adminHeader !== null) {
    return {
      hasTokenHeader: true,
      token: adminHeader.trim(),
    };
  }

  return { hasTokenHeader: false, token: "" };
}

/**
 * Resolves caller workspace_id, allowedAccessLevels, and actor strictly on the server.
 *
 * - Token header present (`Authorization: Bearer ...` or `x-margin-admin-token`):
 *   Verifies against `process.env.MARGIN_ADMIN_TOKEN` via SHA-256 + `crypto.timingSafeEqual`.
 *   Fails closed with `401 Unauthorized` if invalid or if `MARGIN_ADMIN_TOKEN` is unset.
 *   Authenticated admins receive `['public', 'private']` and may optionally scope
 *   `workspaceId` via a validated `x-margin-workspace` header (defaults to `'default'`).
 * - No token header present:
 *   Defaults safely to `workspaceId = 'default'`, `allowedAccessLevels = ['public']`,
 *   `actor = 'public-user'`, `isAdmin = false`. Rejects non-default `x-margin-workspace`
 *   headers with `403 Forbidden`.
 */
export function resolveAuthContext(request: Request): AuthContext {
  const { hasTokenHeader, token } = extractProvidedToken(request.headers);
  const requestedWorkspaceHeader = request.headers.get("x-margin-workspace")?.trim() ?? "";

  if (hasTokenHeader) {
    const expectedToken = process.env.MARGIN_ADMIN_TOKEN?.trim() ?? "";
    if (!expectedToken || !token || !constantTimeTokenMatch(token, expectedToken)) {
      throw new ApiError(401, "UNAUTHORIZED", "Invalid or unconfigured admin token.");
    }

    const workspaceId = requestedWorkspaceHeader || DEFAULT_WORKSPACE_ID;
    if (!WORKSPACE_ID_REGEX.test(workspaceId)) {
      throw new ApiError(
        400,
        "INVALID_WORKSPACE",
        "Workspace ID must match ^[a-z0-9][a-z0-9_-]{0,62}$.",
      );
    }

    return {
      workspaceId,
      allowedAccessLevels: ["public", "private"],
      actor: "admin",
      isAdmin: true,
    };
  }

  if (requestedWorkspaceHeader && requestedWorkspaceHeader !== DEFAULT_WORKSPACE_ID) {
    throw new ApiError(
      403,
      "FORBIDDEN",
      "Admin authentication is required to access non-default workspaces.",
    );
  }

  return {
    workspaceId: DEFAULT_WORKSPACE_ID,
    allowedAccessLevels: ["public"],
    actor: "public-user",
    isAdmin: false,
  };
}

export function assertCanWriteAccessLevel(auth: AuthContext, accessLevel: AccessLevel): void {
  if (accessLevel === "private" && !auth.isAdmin) {
    throw new ApiError(
      403,
      "FORBIDDEN",
      "Admin authentication is required to create or modify private sources.",
    );
  }
}

export function assertAdmin(auth: AuthContext, actionDescription: string): void {
  if (!auth.isAdmin) {
    throw new ApiError(403, "FORBIDDEN", `Admin authentication is required to ${actionDescription}.`);
  }
}
