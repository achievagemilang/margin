"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";

import type {
  AskCitationsEvent,
  AskDoneEvent,
  AskErrorEvent,
  AskMemoProposalEvent,
  AskRefusalEvent,
  AskStepEvent,
  AskTokenEvent,
  DecisionMemoRow,
  ExecutionMode,
} from "@/lib/ask/sse";
import type { RenderedCitation } from "@/lib/citations";
import type { RetrievalMode, SourceType } from "@/lib/retrieval";

import { useAuth } from "../auth-context";
import { MarkdownAnswer } from "../markdown-answer";
import { StatusBadge, toneForStatus } from "../ui/status-badge";
import { EvidenceDrawer } from "./evidence-drawer";
import { MemoPanel } from "./memo-panel";

interface StepItem {
  key: string;
  stepNumber: number;
  toolName: string;
  status: AskStepEvent["status"];
  args?: Record<string, unknown>;
  summary?: string;
  durationMs?: number;
}

const SOURCE_TYPE_OPTIONS: ReadonlyArray<{ value: "" | SourceType; label: string }> = [
  { value: "", label: "All Sources" },
  { value: "markdown", label: "Markdown" },
  { value: "pdf", label: "PDF" },
  { value: "youtube", label: "YouTube" },
  { value: "github", label: "GitHub" },
];

function summarizeArgs(args?: Record<string, unknown>): string {
  if (!args) return "";
  if (typeof args.query === "string") return `"${args.query}"`;
  if (typeof args.from === "string" && typeof args.to === "string") {
    return `${args.from} → ${args.to}`;
  }
  if (typeof args.title === "string") return `"${args.title}"`;
  if (typeof args.chunk_index === "number") return `chunk #${args.chunk_index}`;
  return "";
}

export function AskWorkspace() {
  const { isAdmin, workspaceId, apiFetch } = useAuth();

  const [queryText, setQueryText] = useState("");
  const [executionMode, setExecutionMode] = useState<ExecutionMode>("workflow");
  const [retrievalMode, setRetrievalMode] = useState<RetrievalMode>("hybrid");
  const [sourceType, setSourceType] = useState<"" | SourceType>("");

  const [isStreaming, setIsStreaming] = useState(false);
  const [steps, setSteps] = useState<StepItem[]>([]);
  const [answerText, setAnswerText] = useState("");
  const [citations, setCitations] = useState<RenderedCitation[]>([]);
  const [activeCitationIndex, setActiveCitationIndex] = useState<number | null>(null);
  const [refusal, setRefusal] = useState<AskRefusalEvent | null>(null);
  const [doneEvent, setDoneEvent] = useState<AskDoneEvent | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);

  const [memos, setMemos] = useState<DecisionMemoRow[]>([]);
  const [memosLoading, setMemosLoading] = useState(true);
  const [auditConfirmations, setAuditConfirmations] = useState<Record<string, string>>({});

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await apiFetch("/api/memos?limit=20", { cache: "no-store" });
        if (!response.ok || cancelled) return;
        const body = (await response.json()) as { memos?: DecisionMemoRow[] };
        if (!cancelled && Array.isArray(body.memos)) {
          setMemos(body.memos);
        }
      } catch {
        // Non-fatal
      } finally {
        if (!cancelled) {
          setMemosLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiFetch, isAdmin, workspaceId]);

  const validCitationNumbers = useMemo(() => {
    if (citations.length === 0) return undefined;
    return new Set(citations.map((c) => c.index));
  }, [citations]);

  const handleSelectCitation = useCallback((index: number) => {
    setActiveCitationIndex(index);
  }, []);

  const handleMemoUpdated = useCallback((updated: DecisionMemoRow, auditAction: string) => {
    setMemos((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
    setAuditConfirmations((prev) => ({ ...prev, [updated.id]: auditAction }));
  }, []);

  const handleCancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsStreaming(false);
  }, []);

  async function submitQuery() {
    const trimmed = queryText.trim();
    if (!trimmed || isStreaming) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setIsStreaming(true);
    setSteps([]);
    setAnswerText("");
    setCitations([]);
    setActiveCitationIndex(null);
    setRefusal(null);
    setDoneEvent(null);
    setStreamError(null);

    try {
      const response = await apiFetch("/api/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: trimmed,
          executionMode,
          retrievalMode,
          ...(sourceType ? { sourceType } : {}),
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        let message = `Request failed (HTTP ${response.status}).`;
        try {
          const body = (await response.json()) as { error?: { message?: string } };
          if (body.error?.message) message = body.error.message;
        } catch {
          // Non-JSON error
        }
        setStreamError(message);
        return;
      }

      const reader = response.body?.getReader();
      if (!reader) {
        setStreamError("Response stream is unavailable.");
        return;
      }

      const decoder = new TextDecoder();
      let buffer = "";

      const processBlock = (block: string) => {
        const trimmedBlock = block.trim();
        if (!trimmedBlock) return;

        let eventName = "message";
        const dataLines: string[] = [];

        for (const line of trimmedBlock.split(/\r?\n/)) {
          if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trim());
          }
        }

        if (dataLines.length === 0) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(dataLines.join("\n"));
        } catch {
          return;
        }

        switch (eventName) {
          case "step": {
            const evt = parsed as AskStepEvent;
            setSteps((prev) => {
              const runningIdx = prev.findIndex(
                (item) =>
                  item.stepNumber === evt.stepNumber &&
                  item.toolName === evt.toolName &&
                  item.status === "RUNNING",
              );
              const nextItem: StepItem = {
                key: `${evt.stepNumber}-${evt.toolName}-${prev.length}`,
                stepNumber: evt.stepNumber,
                toolName: evt.toolName,
                status: evt.status,
                args: evt.args,
                summary: evt.summary,
                durationMs: evt.durationMs,
              };
              if (runningIdx >= 0 && evt.status !== "RUNNING") {
                const updated = [...prev];
                updated[runningIdx] = { ...nextItem, key: prev[runningIdx].key };
                return updated;
              }
              return [...prev, nextItem];
            });
            break;
          }
          case "token": {
            const evt = parsed as AskTokenEvent;
            setAnswerText((prev) => prev + evt.text);
            break;
          }
          case "citations": {
            const evt = parsed as AskCitationsEvent;
            setAnswerText(evt.renderedText);
            setCitations(evt.citations);
            break;
          }
          case "memo_proposal": {
            const evt = parsed as AskMemoProposalEvent;
            setMemos((prev) => {
              const exists = prev.some((m) => m.id === evt.memo.id);
              return exists ? prev : [evt.memo, ...prev];
            });
            break;
          }
          case "refusal": {
            setRefusal(parsed as AskRefusalEvent);
            break;
          }
          case "done": {
            setDoneEvent(parsed as AskDoneEvent);
            break;
          }
          case "error": {
            const evt = parsed as AskErrorEvent;
            setStreamError(evt.message || "Stream error occurred.");
            break;
          }
          default:
            break;
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop() ?? "";
        for (const part of parts) {
          processBlock(part);
        }
      }

      if (buffer.trim()) {
        processBlock(buffer);
      }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        return;
      }
      setStreamError("Connection interrupted while streaming answer.");
    } finally {
      setIsStreaming(false);
      abortRef.current = null;
    }
  }

  function handleFormSubmit(event: FormEvent) {
    event.preventDefault();
    void submitQuery();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void submitQuery();
    }
  }

  return (
    <div className="space-y-6">
      {/* Editorial Title Strip */}
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-stone-200 pb-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-stone-950">
            Cited Q&amp;A Workspace
          </h1>
          <p className="mt-1 text-sm text-stone-600">
            Ask grounded questions across workspace documents with pre-LLM refusals, bounded agent
            tools, and verbatim chunk citations.
          </p>
        </div>
        <div className="flex items-center gap-2 font-mono text-xs text-stone-500">
          <span>workspace:</span>
          <span className="rounded border border-stone-200 bg-white px-2 py-0.5 text-stone-800">
            {workspaceId}
          </span>
          <StatusBadge
            label={isAdmin ? "ACL: public + private" : "ACL: public only"}
            tone={isAdmin ? "emerald" : "stone"}
          />
        </div>
      </div>

      {/* Main Split Layout: Answer + Memos on Left, Evidence Drawer on Right */}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px] lg:items-start">
        <div className="space-y-6">
          {/* Prompt Composer Card */}
          <form
            onSubmit={handleFormSubmit}
            className="rounded-lg border border-stone-200 bg-white p-4 shadow-xs space-y-4"
          >
            {/* Controls Bar */}
            <div className="flex flex-wrap items-center gap-3">
              {/* Execution Mode */}
              <div className="flex items-center gap-1 rounded-md border border-stone-200 bg-[#FAF9F6] p-0.5">
                <button
                  type="button"
                  onClick={() => setExecutionMode("workflow")}
                  className={`rounded px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                    executionMode === "workflow"
                      ? "bg-stone-900 text-white"
                      : "text-stone-600 hover:text-stone-900"
                  }`}
                >
                  Fast Workflow
                </button>
                <button
                  type="button"
                  onClick={() => setExecutionMode("agent")}
                  className={`rounded px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                    executionMode === "agent"
                      ? "bg-stone-900 text-white"
                      : "text-stone-600 hover:text-stone-900"
                  }`}
                >
                  Bounded Agent
                </button>
              </div>

              {/* Retrieval Mode */}
              <div className="flex items-center gap-1 rounded-md border border-stone-200 bg-[#FAF9F6] p-0.5">
                {(
                  [
                    { id: "hybrid", label: "Hybrid RRF" },
                    { id: "vector", label: "Vector" },
                    { id: "fts", label: "Keyword" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setRetrievalMode(opt.id)}
                    className={`rounded px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                      retrievalMode === opt.id
                        ? "bg-white text-stone-950 shadow-xs border border-stone-200"
                        : "text-stone-600 hover:text-stone-900"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {/* Optional Source-Type Filter */}
              <label className="ml-auto flex items-center gap-1.5 text-xs text-stone-600">
                <span className="font-mono text-[11px] uppercase tracking-wider text-stone-500">
                  Source
                </span>
                <select
                  value={sourceType}
                  onChange={(e) => setSourceType(e.target.value as "" | SourceType)}
                  className="rounded-md border border-stone-200 bg-[#FAF9F6] px-2 py-1 text-xs text-stone-800 focus:border-stone-900 focus:outline-none"
                >
                  {SOURCE_TYPE_OPTIONS.map((opt) => (
                    <option key={opt.label} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {/* Prompt Input */}
            <div>
              <label htmlFor="margin-ask-input" className="sr-only">
                Ask Margin a question
              </label>
              <textarea
                id="margin-ask-input"
                rows={3}
                value={queryText}
                onChange={(e) => setQueryText(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={
                  executionMode === "agent"
                    ? "Ask a multi-hop question or request a decision memo (e.g., 'Find our rollback trigger and draft a decision memo with action items')..."
                    : "Ask a question grounded in your workspace library..."
                }
                className="w-full resize-y rounded-md border border-stone-200 bg-[#FAF9F6] px-3 py-2.5 text-sm text-stone-900 placeholder:text-stone-400 focus:border-stone-900 focus:bg-white focus:outline-none"
              />
            </div>

            <div className="flex items-center justify-between gap-3">
              <p className="font-mono text-[11px] text-stone-500">
                {executionMode === "agent"
                  ? "Max 4 steps · 8s tool timeout · HITL write gate"
                  : "Single-pass grounded stream · 0-token pre-LLM refusal"}
              </p>
              <div className="flex items-center gap-2">
                {isStreaming && (
                  <button
                    type="button"
                    onClick={handleCancel}
                    className="rounded-md border border-stone-300 px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100 cursor-pointer"
                  >
                    Stop
                  </button>
                )}
                <button
                  type="submit"
                  disabled={isStreaming || !queryText.trim()}
                  className="rounded-md bg-stone-900 px-4 py-1.5 text-xs font-medium text-white transition-colors hover:bg-stone-800 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                >
                  {isStreaming ? "Streaming…" : "Ask Margin"}
                </button>
              </div>
            </div>
          </form>

          {/* Stream Error Banner */}
          {streamError && (
            <div
              role="alert"
              className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-900"
            >
              {streamError}
            </div>
          )}

          {/* Live Agent Steps Pills */}
          {steps.length > 0 && (
            <div className="rounded-lg border border-stone-200 bg-white p-4 space-y-2.5">
              <p className="font-mono text-[11px] font-semibold uppercase tracking-wider text-stone-500">
                Agent Execution Trace
              </p>
              <div className="flex flex-wrap gap-2">
                {steps.map((step) => {
                  const argPreview = summarizeArgs(step.args);
                  return (
                    <div
                      key={step.key}
                      title={step.summary ?? ""}
                      className={`inline-flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
                        step.toolName === "model_fallback"
                          ? "border-amber-200 bg-amber-50 text-amber-950"
                          : "border-stone-200 bg-[#FAF9F6] text-stone-800"
                      }`}
                    >
                      <span className="font-mono text-[10px] text-stone-400">
                        #{step.stepNumber}
                      </span>
                      <span className="font-mono font-medium">{step.toolName}</span>
                      {argPreview && (
                        <span className="max-w-[200px] truncate text-[11px] text-stone-500">
                          {argPreview}
                        </span>
                      )}
                      <StatusBadge label={step.status} tone={toneForStatus(step.status)} />
                      {typeof step.durationMs === "number" && step.durationMs > 0 && (
                        <span className="font-mono text-[10px] text-stone-500 tabular-nums">
                          {step.durationMs}ms
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Deterministic Refusal Card */}
          {refusal && (
            <section
              aria-label="Pre-LLM Refusal"
              className="rounded-lg border border-rose-200 bg-rose-50/70 p-5 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <StatusBadge label="REFUSED" tone="rose" />
                  <h2 className="text-sm font-semibold text-rose-950">
                    Deterministic Grounding Refusal
                  </h2>
                </div>
                <span className="font-mono text-[11px] text-rose-800 tabular-nums">
                  {doneEvent?.metrics.outputTokens ?? 0} generation tokens · $
                  {(doneEvent?.metrics.costUsd ?? 0).toFixed(4)}
                </span>
              </div>
              <p className="text-sm leading-6 text-rose-950">{refusal.message}</p>
              <div className="grid gap-2 rounded-md border border-rose-200/80 bg-white/80 p-3 font-mono text-xs sm:grid-cols-3">
                <div>
                  <span className="text-[10px] uppercase text-stone-500">Top Similarity</span>
                  <p className="mt-0.5 font-semibold text-rose-900 tabular-nums">
                    {refusal.topSimilarity.toFixed(4)}
                  </p>
                </div>
                <div>
                  <span className="text-[10px] uppercase text-stone-500">Refusal Floor</span>
                  <p className="mt-0.5 font-semibold text-stone-900 tabular-nums">
                    {refusal.threshold.toFixed(2)}
                  </p>
                </div>
                <div>
                  <span className="text-[10px] uppercase text-stone-500">Reason</span>
                  <p className="mt-0.5 text-[11px] text-stone-700">{refusal.reason}</p>
                </div>
              </div>
            </section>
          )}

          {/* Streamed Grounded Answer Card */}
          {(answerText || (isStreaming && !refusal)) && !refusal && (
            <article className="rounded-lg border border-stone-200 bg-white p-5 shadow-xs space-y-4">
              <div className="flex items-center justify-between border-b border-stone-100 pb-2.5">
                <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-stone-500">
                  Grounded Answer
                </span>
                {isStreaming && (
                  <span className="font-mono text-[11px] text-amber-700">Streaming tokens…</span>
                )}
              </div>

              {answerText ? (
                <MarkdownAnswer
                  content={answerText}
                  validCitationNumbers={validCitationNumbers}
                  activeCitationIndex={activeCitationIndex}
                  onSelectCitation={handleSelectCitation}
                />
              ) : (
                <p className="text-xs text-stone-400">Retrieving evidence and generating…</p>
              )}

              {/* Clickable Citation Strip */}
              {citations.length > 0 && (
                <div className="border-t border-stone-100 pt-3">
                  <p className="font-mono text-[10px] uppercase tracking-wider text-stone-500">
                    Cited Evidence ({citations.length})
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {citations.map((c) => (
                      <button
                        key={c.chunkId}
                        type="button"
                        onClick={() => handleSelectCitation(c.index)}
                        className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-left text-xs transition-colors cursor-pointer ${
                          activeCitationIndex === c.index
                            ? "border-stone-900 bg-stone-900 text-white"
                            : "border-stone-200 bg-[#FAF9F6] text-stone-800 hover:border-stone-400"
                        }`}
                      >
                        <span className="font-mono font-semibold">[{c.index}]</span>
                        <span className="max-w-[200px] truncate">{c.sourceTitle}</span>
                        <span className="font-mono text-[10px] opacity-75 tabular-nums">
                          {c.cosineSimilarity.toFixed(2)}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Telemetry Footer */}
              {doneEvent && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-stone-100 pt-3 font-mono text-[11px] text-stone-500 tabular-nums">
                  <span>
                    model: <strong className="text-stone-800">{doneEvent.modelUsed ?? "none"}</strong>
                  </span>
                  {doneEvent.fallbackUsed && (
                    <StatusBadge label="FALLBACK USED" tone="amber" />
                  )}
                  {doneEvent.cacheHit && <StatusBadge label="EMBED CACHE HIT" tone="emerald" />}
                  {doneEvent.metrics.ttftMs !== null && (
                    <span>TTFT: {doneEvent.metrics.ttftMs}ms</span>
                  )}
                  <span>Total: {doneEvent.metrics.totalMs}ms</span>
                  <span>
                    Tokens: {doneEvent.metrics.inputTokens}↑ / {doneEvent.metrics.outputTokens}↓
                  </span>
                  <span>Cost: ${doneEvent.metrics.costUsd.toFixed(6)}</span>
                </div>
              )}
            </article>
          )}

          {/* HITL Decision Memos Panel */}
          <MemoPanel
            memos={memos}
            isLoading={memosLoading}
            onMemoUpdated={handleMemoUpdated}
            auditConfirmations={auditConfirmations}
          />
        </div>

        {/* Sticky Right-Side Evidence Drawer */}
        <div className="lg:sticky lg:top-20">
          <EvidenceDrawer
            citations={citations}
            activeIndex={activeCitationIndex}
            onSelectIndex={handleSelectCitation}
            onClose={() => setActiveCitationIndex(null)}
          />
        </div>
      </div>
    </div>
  );
}
