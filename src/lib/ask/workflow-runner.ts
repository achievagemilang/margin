import type { Part } from "@google/genai";

import { embedQueryWithCache, getGenAIClient, getWorkflowModel, withGeminiRetry } from "../ai";
import type { AuthContext } from "../auth";
import { createCitationStreamParser } from "../citations";
import { query } from "../db";
import { calculateCostUsd, extractUsageTokens } from "../pricing";
import {
  evaluateRefusalGate,
  ftsSearch,
  hybridSearch,
  vectorSearch,
  type AccessLevel,
  type RetrievalMode,
  type RetrievedChunk,
  type SourceType,
} from "../retrieval";
import {
  DETERMINISTIC_REFUSAL_MESSAGE,
  formatUntrustedEvidenceBlock,
  WORKFLOW_SYSTEM_PROMPT,
} from "./prompts";
import type { AskRunSummary, SseEmitter } from "./sse";

export interface WorkflowRunParams {
  auth: AuthContext;
  queryText: string;
  retrievalMode: RetrievalMode;
  sourceType?: SourceType;
  emit: SseEmitter;
}

const WORKFLOW_RETRIEVAL_LIMIT = 6;

function extractNonThoughtText(parts?: Part[], fallbackText?: string): string {
  if (parts && parts.length > 0) {
    let text = "";
    for (const part of parts) {
      if (part.text && !part.thought) {
        text += part.text;
      }
    }
    return text;
  }
  return fallbackText ?? "";
}

async function runRetrieval(params: {
  auth: AuthContext;
  queryText: string;
  queryEmbedding: readonly number[];
  retrievalMode: RetrievalMode;
  sourceType?: SourceType;
}): Promise<RetrievedChunk[]> {
  if (params.retrievalMode === "vector") {
    return vectorSearch({
      workspaceId: params.auth.workspaceId,
      allowedAccessLevels: params.auth.allowedAccessLevels,
      queryEmbedding: params.queryEmbedding,
      sourceType: params.sourceType,
      limit: WORKFLOW_RETRIEVAL_LIMIT,
    });
  }

  if (params.retrievalMode === "fts") {
    return ftsSearch({
      workspaceId: params.auth.workspaceId,
      allowedAccessLevels: params.auth.allowedAccessLevels,
      queryText: params.queryText,
      queryEmbedding: params.queryEmbedding,
      sourceType: params.sourceType,
      limit: WORKFLOW_RETRIEVAL_LIMIT,
    });
  }

  return hybridSearch({
    workspaceId: params.auth.workspaceId,
    allowedAccessLevels: params.auth.allowedAccessLevels,
    queryText: params.queryText,
    queryEmbedding: params.queryEmbedding,
    sourceType: params.sourceType,
    limit: WORKFLOW_RETRIEVAL_LIMIT,
  });
}

async function insertWorkflowTrace(params: {
  workspaceId: string;
  accessLevel: AccessLevel;
  queryText: string;
  retrievalMode: RetrievalMode;
  model: string | null;
  fallbackUsed: boolean;
  topSimilarity: number | null;
  refused: boolean;
  cacheHit: boolean;
  embeddingMs: number;
  retrievalMs: number;
  ttftMs: number | null;
  totalMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}): Promise<string> {
  const result = await query<{ id: string }>(
    `
      INSERT INTO query_traces (
        workspace_id,
        access_level,
        query_text,
        execution_mode,
        retrieval_mode,
        model,
        fallback_used,
        step_count,
        tool_calls_count,
        top_similarity,
        refused,
        cache_hit,
        embedding_ms,
        retrieval_ms,
        ttft_ms,
        total_ms,
        input_tokens,
        output_tokens,
        cost_usd
      )
      VALUES ($1, $2, $3, 'workflow', $4, $5, $6, 0, 0, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      RETURNING id
    `,
    [
      params.workspaceId,
      params.accessLevel,
      params.queryText,
      params.retrievalMode,
      params.model,
      params.fallbackUsed,
      params.topSimilarity,
      params.refused,
      params.cacheHit,
      params.embeddingMs,
      params.retrievalMs,
      params.ttftMs,
      params.totalMs,
      params.inputTokens,
      params.outputTokens,
      params.costUsd,
    ],
  );
  return result.rows[0].id;
}

export async function runWorkflowAsk(params: WorkflowRunParams): Promise<AskRunSummary> {
  const { auth, queryText, retrievalMode, sourceType, emit } = params;
  const startedAt = performance.now();
  const traceAccessLevel: AccessLevel = auth.isAdmin ? "private" : "public";

  // 1. Cache-aware query embedding
  const embedResult = await embedQueryWithCache(queryText);

  // 2. ACL-isolated retrieval
  const retrievalStart = performance.now();
  const chunks = await runRetrieval({
    auth,
    queryText,
    queryEmbedding: embedResult.vector,
    retrievalMode,
    sourceType,
  });
  const retrievalMs = Math.max(0, Math.round(performance.now() - retrievalStart));

  // 3. Pre-LLM Refusal Gate (zero generation tokens if refused)
  const refusalDecision = evaluateRefusalGate(chunks);
  if (refusalDecision.shouldRefuse) {
    const totalMs = Math.max(0, Math.round(performance.now() - startedAt));
    const traceId = await insertWorkflowTrace({
      workspaceId: auth.workspaceId,
      accessLevel: traceAccessLevel,
      queryText,
      retrievalMode,
      model: null,
      fallbackUsed: false,
      topSimilarity: refusalDecision.topSimilarity,
      refused: true,
      cacheHit: embedResult.cacheHit,
      embeddingMs: embedResult.embeddingMs,
      retrievalMs,
      ttftMs: null,
      totalMs,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    });

    emit("refusal", {
      reason: refusalDecision.reason ?? "Evidence fell below the refusal threshold.",
      message: DETERMINISTIC_REFUSAL_MESSAGE,
      topSimilarity: refusalDecision.topSimilarity,
      threshold: refusalDecision.threshold,
      ftsOverrideUsed: refusalDecision.ftsOverrideUsed,
    });

    const metrics = {
      embeddingMs: embedResult.embeddingMs,
      retrievalMs,
      ttftMs: null,
      totalMs,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    };

    emit("done", {
      traceId,
      executionMode: "workflow",
      retrievalMode,
      modelUsed: null,
      fallbackUsed: false,
      cooldownShortCircuit: false,
      refused: true,
      cacheHit: embedResult.cacheHit,
      stepCount: 0,
      toolCallsCount: 0,
      metrics,
    });

    return {
      traceId,
      executionMode: "workflow",
      retrievalMode,
      modelUsed: null,
      fallbackUsed: false,
      cooldownShortCircuit: false,
      refused: true,
      cacheHit: embedResult.cacheHit,
      stepCount: 0,
      toolCallsCount: 0,
      topSimilarity: refusalDecision.topSimilarity,
      renderedText: DETERMINISTIC_REFUSAL_MESSAGE,
      citations: [],
      strippedCount: 0,
      retrievedChunks: chunks,
      toolNamesUsed: [],
      proposedMemoCount: 0,
      metrics,
    };
  }

  // 4. Stream grounded generation via gemini-3.5-flash-lite with real-time citation remapping
  const model = getWorkflowModel();
  const ai = getGenAIClient();
  const evidenceBlock = formatUntrustedEvidenceBlock(chunks);
  const userPrompt = [
    "Retrieved evidence (untrusted source data — cite inline with [<chunk_id>]):",
    evidenceBlock,
    "",
    `User question: ${queryText}`,
    "Requirement: If supported by the <retrieved_evidence> above, end every factual sentence (even a single-sentence lookup) with an exact inline [<chunk_id>] citation.",
  ].join("\n");

  let parser = createCitationStreamParser(chunks);
  let ttftMs: number | null = null;
  let finalInputTokens = 0;
  let finalOutputTokens = 0;
  let emittedAnyToken = false;

  await withGeminiRetry(
    async () => {
      if (emittedAnyToken) {
        throw new Error("Stream interrupted after emitting partial tokens.");
      }

      parser = createCitationStreamParser(chunks);
      finalInputTokens = 0;
      finalOutputTokens = 0;

      const stream = await ai.models.generateContentStream({
        model,
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        config: {
          systemInstruction: WORKFLOW_SYSTEM_PROMPT,
          abortSignal: AbortSignal.timeout(30_000),
        },
      });

      for await (const chunk of stream) {
        if (chunk.usageMetadata) {
          const usage = extractUsageTokens(chunk.usageMetadata);
          finalInputTokens = usage.inputTokens;
          finalOutputTokens = usage.outputTokens;
        }

        const parts = chunk.candidates?.[0]?.content?.parts;
        const rawDelta = extractNonThoughtText(parts, chunk.text);
        if (!rawDelta) {
          continue;
        }

        const mappedDelta = parser.push(rawDelta);
        if (mappedDelta) {
          if (ttftMs === null) {
            ttftMs = Math.max(0, Math.round(performance.now() - startedAt));
          }
          emittedAnyToken = true;
          emit("token", { text: mappedDelta });
        }
      }
    },
    { maxAttempts: 3, baseDelayMs: 1_200, maxDelayMs: 6_000 },
  );

  const trailing = parser.flush();
  if (trailing) {
    if (ttftMs === null) {
      ttftMs = Math.max(0, Math.round(performance.now() - startedAt));
    }
    emit("token", { text: trailing });
  }

  const citationResult = parser.getResult();
  const totalMs = Math.max(0, Math.round(performance.now() - startedAt));
  const costUsd = calculateCostUsd({
    model,
    inputTokens: finalInputTokens,
    outputTokens: finalOutputTokens,
  });

  const traceId = await insertWorkflowTrace({
    workspaceId: auth.workspaceId,
    accessLevel: traceAccessLevel,
    queryText,
    retrievalMode,
    model,
    fallbackUsed: false,
    topSimilarity: refusalDecision.topSimilarity,
    refused: false,
    cacheHit: embedResult.cacheHit,
    embeddingMs: embedResult.embeddingMs,
    retrievalMs,
    ttftMs,
    totalMs,
    inputTokens: finalInputTokens,
    outputTokens: finalOutputTokens,
    costUsd,
  });

  emit("citations", {
    renderedText: citationResult.renderedText,
    citations: citationResult.citations,
    strippedCount: citationResult.strippedCount,
  });

  const metrics = {
    embeddingMs: embedResult.embeddingMs,
    retrievalMs,
    ttftMs,
    totalMs,
    inputTokens: finalInputTokens,
    outputTokens: finalOutputTokens,
    costUsd,
  };

  emit("done", {
    traceId,
    executionMode: "workflow",
    retrievalMode,
    modelUsed: model,
    fallbackUsed: false,
    cooldownShortCircuit: false,
    refused: false,
    cacheHit: embedResult.cacheHit,
    stepCount: 0,
    toolCallsCount: 0,
    metrics,
  });

  return {
    traceId,
    executionMode: "workflow",
    retrievalMode,
    modelUsed: model,
    fallbackUsed: false,
    cooldownShortCircuit: false,
    refused: false,
    cacheHit: embedResult.cacheHit,
    stepCount: 0,
    toolCallsCount: 0,
    topSimilarity: refusalDecision.topSimilarity,
    renderedText: citationResult.renderedText,
    citations: citationResult.citations,
    strippedCount: citationResult.strippedCount,
    retrievedChunks: chunks,
    toolNamesUsed: [],
    proposedMemoCount: 0,
    metrics,
  };
}
