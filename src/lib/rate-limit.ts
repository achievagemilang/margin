import type { AuthContext } from "./auth";
import { ApiError } from "./http";
import { getRedisClient } from "./redis";

export type RateLimitedRoute = "ask" | "sources";

const WINDOW_SECONDS = 3_600; // 1-hour fixed window
const DEFAULT_LIMITS_PER_HOUR: Record<RateLimitedRoute, number> = {
  ask: 30,
  sources: 10,
};

function parseHourlyLimit(route: RateLimitedRoute): number {
  const envKey = route === "ask" ? "RATE_LIMIT_ASK_PER_HOUR" : "RATE_LIMIT_SOURCES_PER_HOUR";
  const raw = process.env[envKey]?.trim();
  if (!raw) {
    return DEFAULT_LIMITS_PER_HOUR[route];
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_LIMITS_PER_HOUR[route];
  }
  return parsed;
}

function firstForwardedIp(headerValue: string | null): string | null {
  if (!headerValue) {
    return null;
  }
  const first = headerValue.split(",")[0]?.trim();
  return first && first.length > 0 ? first : null;
}

/**
 * Extracts the best-available client IP from Vercel/proxy forwarding headers,
 * taking the first trimmed entry from comma-separated forwarding lists.
 */
export function extractClientIp(request: Request): string {
  return (
    firstForwardedIp(request.headers.get("x-vercel-forwarded-for")) ??
    firstForwardedIp(request.headers.get("x-forwarded-for")) ??
    firstForwardedIp(request.headers.get("x-real-ip")) ??
    "unknown"
  );
}

/**
 * Lightweight Upstash Redis fixed-window IP rate limiter for unauthenticated public routes.
 * - Admin bypass: skips rate limiting whenever `auth.isAdmin === true`.
 * - Fail-open: no-ops cleanly when Upstash Redis is unconfigured locally or transiently errors.
 * - Throws `ApiError(429, "RATE_LIMITED", ..., { "Retry-After": ... })` when exceeded.
 */
export async function enforcePublicRateLimit(
  request: Request,
  auth: AuthContext,
  route: RateLimitedRoute,
): Promise<void> {
  if (auth.isAdmin) {
    return;
  }

  const redis = getRedisClient();
  if (!redis.isEnabled) {
    return;
  }

  const limit = parseHourlyLimit(route);
  const ip = extractClientIp(request);
  const key = `rl:v1:${route}:${ip}`;

  let windowState: { count: number; ttlSeconds: number } | null;
  try {
    windowState = await redis.incrementWindow(key, WINDOW_SECONDS);
  } catch (error) {
    console.warn(`[rate-limit] Redis error on ${route}, failing open:`, error);
    return;
  }

  if (!windowState) {
    return;
  }

  if (windowState.count > limit) {
    const retryAfter = Math.max(1, Math.ceil(windowState.ttlSeconds));
    throw new ApiError(
      429,
      "RATE_LIMITED",
      `Public rate limit exceeded for /api/${route} (${limit} requests/hour). Please retry in ${retryAfter}s or authenticate with an admin token.`,
      {
        "Retry-After": String(retryAfter),
      },
    );
  }
}
