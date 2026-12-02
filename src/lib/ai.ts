import { createHash } from "node:crypto";

import {
  GoogleGenAI,
  ThinkingLevel,
  type Content,
  type GenerateContentConfig,
  type Part,
} from "@google/genai";

import { getRedisClient } from "./redis";

export const EMBEDDING_DIMENSIONS = 768 as const;
export const DEFAULT_EMBEDDING_CACHE_TTL_SECONDS = 86_400; // 24 hours

export const DEFAULT_EMBEDDING_MODEL = "gemini-embedding-2";
export const DEFAULT_AGENT_MODEL = "gemini-3.8-flash";
export const DEFAULT_WORKFLOW_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_AGENT_503_COOLDOWN_MS = 60_000;

declare global {
  var __marginModelCooldownUntil: Map<string, number> | undefined;
}

function getModelCooldownMap(): Map<string, number> {
  if (!globalThis.__marginModelCooldownUntil) {
    globalThis.__marginModelCooldownUntil = new Map<string, number>();
  }
  return globalThis.__marginModelCooldownUntil;
}

export function getAgent503CooldownMs(): number {
  const raw = process.env.GEMINI_AGENT_503_COOLDOWN_MS?.trim();
  if (!raw) {
    return DEFAULT_AGENT_503_COOLDOWN_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_AGENT_503_COOLDOWN_MS;
  }
  return Math.min(300_000, parsed);
}

/**
 * Returns true specifically for persistent HTTP 503 / UNAVAILABLE upstream errors.
 */
export function isServiceUnavailableGeminiError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const status = (error as { status?: unknown }).status;
  if (status === 503) {
    return true;
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message
        : "";
  return message.includes("UNAVAILABLE") || message.includes('"code":503');
}

/**
 * Returns true for upstream capacity/quota errors (HTTP 503 UNAVAILABLE or
 * HTTP 429 RESOURCE_EXHAUSTED) that should trip the 60s in-memory circuit-breaker
 * cooldown so subsequent Agent Mode requests bypass wasted primary retries.
 */
export function isCircuitBreakerGeminiError(error: unknown): boolean {
  if (isServiceUnavailableGeminiError(error)) {
    return true;
  }
  if (!error || typeof error !== "object") {
    return false;
  }
  const status = (error as { status?: unknown }).status;
  if (status === 429) {
    return true;
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message
        : "";
  return message.includes("RESOURCE_EXHAUSTED") || message.includes('"code":429');
}

export function getModelCooldownRemainingMs(model: string, nowMs: number = Date.now()): number {
  const map = getModelCooldownMap();
  const expiresAt = map.get(model);
  if (expiresAt === undefined) {
    return 0;
  }
  const remaining = expiresAt - nowMs;
  if (remaining <= 0) {
    map.delete(model);
    return 0;
  }
  return remaining;
}

export function isModelInCooldown(model: string, nowMs: number = Date.now()): boolean {
  return getModelCooldownRemainingMs(model, nowMs) > 0;
}

export function tripModel503Cooldown(
  model: string,
  durationMs: number = getAgent503CooldownMs(),
  nowMs: number = Date.now(),
): number {
  if (durationMs <= 0) {
    return 0;
  }
  getModelCooldownMap().set(model, nowMs + durationMs);
  return durationMs;
}

export function clearModel503Cooldowns(): void {
  getModelCooldownMap().clear();
}

export function resetModelCooldownsForTesting(): void {
  clearModel503Cooldowns();
}

export type AgentThinkingLevel = "LOW" | "MEDIUM" | "HIGH";

export interface EmbedQueryResult {
  vector: number[];
  cacheHit: boolean;
  embeddingMs: number;
}

export function isRetryableGeminiError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError" || name === "TimeoutError") {
    return true;
  }
  const status = (error as { status?: unknown }).status;
  if (status === 429 || status === 500 || status === 503 || status === 504) {
    return true;
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message
        : "";
  const causeCode =
    error instanceof Error &&
    error.cause &&
    typeof error.cause === "object" &&
    "code" in error.cause &&
    typeof (error.cause as { code?: unknown }).code === "string"
      ? (error.cause as { code: string }).code
      : "";
  if (
    causeCode === "UND_ERR_CONNECT_TIMEOUT" ||
    causeCode === "UND_ERR_HEADERS_TIMEOUT" ||
    causeCode === "UND_ERR_SOCKET" ||
    causeCode === "ECONNRESET" ||
    causeCode === "ETIMEDOUT"
  ) {
    return true;
  }

  return (
    message.includes("UNAVAILABLE") ||
    message.includes("RESOURCE_EXHAUSTED") ||
    message.includes("This operation was aborted") ||
    message.includes("fetch failed") ||
    message.includes('"code":503') ||
    message.includes('"code":429')
  );
}

export interface GeminiRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

/**
 * Bounded exponential-backoff retry helper for transient Gemini 429/503 demand spikes
 * and per-turn request timeouts.
 */
export async function withGeminiRetry<T>(
  operation: () => Promise<T>,
  optionsOrMaxAttempts: number | GeminiRetryOptions = 3,
): Promise<T> {
  const opts: GeminiRetryOptions =
    typeof optionsOrMaxAttempts === "number"
      ? { maxAttempts: optionsOrMaxAttempts }
      : optionsOrMaxAttempts;
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
  const baseDelayMs = Math.max(100, opts.baseDelayMs ?? 1_200);
  const maxDelayMs = Math.max(baseDelayMs, opts.maxDelayMs ?? 6_000);

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !isRetryableGeminiError(error)) {
        throw error;
      }
      const backoffMs =
        Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1)) +
        Math.floor(Math.random() * 350);
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }
  throw lastError;
}

export function getEmbeddingModel(): string {
  return process.env.GEMINI_EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL;
}

export function getAgentModel(): string {
  return process.env.GEMINI_AGENT_MODEL?.trim() || DEFAULT_AGENT_MODEL;
}

export function getWorkflowModel(): string {
  return process.env.GEMINI_WORKFLOW_MODEL?.trim() || DEFAULT_WORKFLOW_MODEL;
}

export function getAgentFallbackModel(): string {
  return process.env.GEMINI_AGENT_FALLBACK_MODEL?.trim() || getWorkflowModel();
}

export function isAgentFallbackEnabled(): boolean {
  return (process.env.GEMINI_AGENT_FALLBACK_ENABLED ?? "true").trim().toLowerCase() !== "false";
}

/**
 * Strips model-specific `thought` parts and opaque `thoughtSignature` tokens when
 * handing an in-flight multi-turn conversation from one Gemini model to a fallback model,
 * while preserving all user text, model text, functionCall, and functionResponse parts.
 */
export function sanitizeContentsForModelSwitch(contents: readonly Content[]): Content[] {
  const sanitized: Content[] = [];
  for (const turn of contents) {
    const rawParts = turn.parts ?? [];
    const keptParts: Part[] = [];
    for (const part of rawParts) {
      if (part.thought) {
        continue;
      }
      if ("thoughtSignature" in part && part.thoughtSignature !== undefined) {
        const clone: Part = { ...part };
        delete clone.thoughtSignature;
        keptParts.push(clone);
      } else {
        keptParts.push(part);
      }
    }
    if (keptParts.length > 0) {
      sanitized.push({
        ...(turn.role ? { role: turn.role } : {}),
        parts: keptParts,
      });
    }
  }
  return sanitized;
}

let cachedClient: GoogleGenAI | undefined;

export function getGenAIClient(): GoogleGenAI {
  if (cachedClient) {
    return cachedClient;
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not set. Add it to .env.local before calling Gemini APIs.");
  }

  cachedClient = new GoogleGenAI({ apiKey });
  return cachedClient;
}

/**
 * Gemini 3.8 Flash generation config helper.
 * Strictly omits temperature, topP, topK, candidateCount, and penalty params,
 * and uses thinkingLevel (LOW | MEDIUM | HIGH — never MINIMAL or thinkingBudget).
 */
export function buildAgentGenerationConfig(
  thinkingLevel: AgentThinkingLevel = "MEDIUM",
  extra?: Omit<
    GenerateContentConfig,
    | "temperature"
    | "topP"
    | "topK"
    | "candidateCount"
    | "presencePenalty"
    | "frequencyPenalty"
    | "thinkingConfig"
  >,
): GenerateContentConfig {
  const levelMap: Record<AgentThinkingLevel, ThinkingLevel> = {
    LOW: ThinkingLevel.LOW,
    MEDIUM: ThinkingLevel.MEDIUM,
    HIGH: ThinkingLevel.HIGH,
  };

  return {
    ...extra,
    thinkingConfig: {
      thinkingLevel: levelMap[thinkingLevel],
    },
  };
}

function l2Normalize(values: readonly number[]): number[] {
  if (values.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Expected ${EMBEDDING_DIMENSIONS}-dimensional embedding vector, received length ${values.length}.`,
    );
  }

  let sumOfSquares = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (!Number.isFinite(v)) {
      throw new Error(`Embedding vector contains non-finite value at index ${i}.`);
    }
    sumOfSquares += v * v;
  }

  const norm = Math.sqrt(sumOfSquares);
  if (norm === 0 || !Number.isFinite(norm)) {
    throw new Error("Embedding vector has zero norm; refusing to persist NaN vector.");
  }

  const normalized = new Array<number>(values.length);
  for (let i = 0; i < values.length; i += 1) {
    normalized[i] = values[i] / norm;
  }
  return normalized;
}

async function embedSingleText(
  text: string,
  taskType: "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY",
): Promise<number[]> {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error(`Cannot embed empty text for taskType=${taskType}.`);
  }

  const ai = getGenAIClient();
  const model = getEmbeddingModel();

  // CRITICAL: gemini-embedding-2 aggregates arrays passed in `contents` into a single vector.
  // Always embed exactly one string per embedContent call.
  const response = await withGeminiRetry(
    () =>
      ai.models.embedContent({
        model,
        contents: trimmed,
        config: {
          taskType,
          outputDimensionality: EMBEDDING_DIMENSIONS,
        },
      }),
    { maxAttempts: 3, baseDelayMs: 800, maxDelayMs: 3_000 },
  );

  const values = response.embeddings?.[0]?.values;
  if (!values) {
    throw new Error(`Gemini embedContent returned no embedding values for model=${model}.`);
  }

  return l2Normalize(values);
}

/**
 * Embeds a single document chunk string using RETRIEVAL_DOCUMENT at 768 dims (L2-normalized).
 */
export async function embedDocument(text: string): Promise<number[]> {
  return embedSingleText(text, "RETRIEVAL_DOCUMENT");
}

/**
 * Embeds a single user query string using RETRIEVAL_QUERY at 768 dims (L2-normalized).
 */
export async function embedQuery(text: string): Promise<number[]> {
  return embedSingleText(text, "RETRIEVAL_QUERY");
}

export function normalizeQueryForCache(text: string): string {
  return text.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

export function buildQueryEmbeddingCacheKey(model: string, normalizedQuery: string): string {
  const hash = createHash("sha256").update(normalizedQuery, "utf8").digest("hex");
  return `embed:v1:${model}:${hash}`;
}

/**
 * Cache-aware query embedding using Upstash Redis keyed by
 * `embed:v1:<model>:<sha256(normalizedQuery)>`.
 * Safely falls through when Redis is unconfigured locally or transiently unavailable.
 */
export async function embedQueryWithCache(
  text: string,
  ttlSeconds: number = DEFAULT_EMBEDDING_CACHE_TTL_SECONDS,
): Promise<EmbedQueryResult> {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error("Cannot embed empty text for taskType=RETRIEVAL_QUERY.");
  }

  const startedAt = performance.now();
  const model = getEmbeddingModel();
  const normalizedQuery = normalizeQueryForCache(trimmed);
  const cacheKey = buildQueryEmbeddingCacheKey(model, normalizedQuery);
  const redis = getRedisClient();

  if (redis.isEnabled) {
    try {
      const cached = await redis.get<unknown>(cacheKey);
      if (
        Array.isArray(cached) &&
        cached.length === EMBEDDING_DIMENSIONS &&
        cached.every((v): v is number => typeof v === "number" && Number.isFinite(v))
      ) {
        return {
          vector: l2Normalize(cached),
          cacheHit: true,
          embeddingMs: Math.max(0, Math.round(performance.now() - startedAt)),
        };
      }
    } catch (error) {
      console.warn("[embedQueryWithCache] Redis GET failed, falling through to Gemini:", error);
    }
  }

  const vector = await embedSingleText(trimmed, "RETRIEVAL_QUERY");

  if (redis.isEnabled) {
    try {
      await redis.set(cacheKey, vector, ttlSeconds);
    } catch (error) {
      console.warn("[embedQueryWithCache] Redis SET failed, continuing uncached:", error);
    }
  }

  return {
    vector,
    cacheHit: false,
    embeddingMs: Math.max(0, Math.round(performance.now() - startedAt)),
  };
}
