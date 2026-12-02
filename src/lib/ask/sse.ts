import type { RenderedCitation } from "../citations";
import type { AccessLevel, RetrievalMode, RetrievedChunk } from "../retrieval";

export type ExecutionMode = "workflow" | "agent";
export type AgentStepStatus = "OK" | "ERROR" | "TIMEOUT" | "BLOCKED";
export type MemoStatus = "PENDING_APPROVAL" | "APPROVED" | "REJECTED";

export interface DecisionMemoRow {
  id: string;
  workspace_id: string;
  access_level: AccessLevel;
  trace_id: string | null;
  title: string;
  summary: string;
  action_items: string[];
  cited_chunk_ids: string[];
  status: MemoStatus;
  reviewed_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface AskStepEvent {
  stepNumber: number;
  toolName: string;
  status: "RUNNING" | AgentStepStatus;
  args?: Record<string, unknown>;
  summary?: string;
  durationMs?: number;
}

export interface AskTokenEvent {
  text: string;
}

export interface AskCitationsEvent {
  renderedText: string;
  citations: RenderedCitation[];
  strippedCount: number;
}

export interface AskMemoProposalEvent {
  memo: DecisionMemoRow;
}

export interface AskRefusalEvent {
  reason: string;
  message: string;
  topSimilarity: number;
  threshold: number;
  ftsOverrideUsed: boolean;
}

export interface AskDoneEvent {
  traceId: string;
  executionMode: ExecutionMode;
  retrievalMode: RetrievalMode;
  modelUsed: string | null;
  fallbackUsed: boolean;
  fallbackReason?: string;
  cooldownShortCircuit?: boolean;
  refused: boolean;
  cacheHit: boolean;
  stepCount: number;
  toolCallsCount: number;
  metrics: {
    embeddingMs: number;
    retrievalMs: number;
    ttftMs: number | null;
    totalMs: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
  };
}

export interface AskErrorEvent {
  code: string;
  message: string;
}

export interface AskSseEventMap {
  step: AskStepEvent;
  token: AskTokenEvent;
  citations: AskCitationsEvent;
  memo_proposal: AskMemoProposalEvent;
  refusal: AskRefusalEvent;
  done: AskDoneEvent;
  error: AskErrorEvent;
}

export interface AskRunSummary {
  traceId: string;
  executionMode: ExecutionMode;
  retrievalMode: RetrievalMode;
  modelUsed: string | null;
  fallbackUsed: boolean;
  fallbackReason?: string;
  cooldownShortCircuit?: boolean;
  refused: boolean;
  cacheHit: boolean;
  stepCount: number;
  toolCallsCount: number;
  topSimilarity: number | null;
  renderedText: string;
  citations: RenderedCitation[];
  strippedCount: number;
  retrievedChunks: RetrievedChunk[];
  toolNamesUsed: string[];
  proposedMemoCount: number;
  metrics: AskDoneEvent["metrics"];
}

export type SseEmitter = <K extends keyof AskSseEventMap>(
  event: K,
  data: AskSseEventMap[K],
) => void;

const textEncoder = new TextEncoder();

export function formatSseEvent<K extends keyof AskSseEventMap>(
  event: K,
  data: AskSseEventMap[K],
): Uint8Array {
  return textEncoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
