"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ExecutionMode } from "@/lib/ask/sse";
import type { EvalCaseType } from "@/lib/eval/fixtures";
import type {
  EvalCaseGrade,
  EvalRunStatus,
  EvalSliceMetrics,
  EvalSummaryMetrics,
} from "@/lib/eval/runner";
import type { AccessLevel, RetrievalMode } from "@/lib/retrieval";

import { useAuth } from "../auth-context";
import { StatusBadge, toneForStatus } from "../ui/status-badge";

type EvalTab = "golden" | "traces" | "audit";

interface TraceKpis {
  totalQueries: number;
  p50Ms: number;
  p95Ms: number;
  refusalRate: number;
  cacheHitRate: number;
  costPer1kUsd: number;
  fallbackCount: number;
}

interface TraceRow {
  id: string;
  workspace_id: string;
  access_level: AccessLevel;
  query_text: string;
  execution_mode: ExecutionMode;
  retrieval_mode: RetrievalMode;
  model: string | null;
  fallback_used: boolean;
  step_count: number;
  tool_calls_count: number;
  top_similarity: number | null;
  refused: boolean;
  cache_hit: boolean;
  embedding_ms: number;
  retrieval_ms: number;
  ttft_ms: number | null;
  total_ms: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  created_at: string;
}

interface AgentStepRow {
  id: string;
  step_number: number;
  tool_name: string;
  tool_args: Record<string, unknown>;
  tool_result_summary: string | null;
  duration_ms: number;
  status: "OK" | "ERROR" | "TIMEOUT" | "BLOCKED";
  created_at: string;
}

interface EvalRunItem {
  id: string;
  workspaceId: string;
  label: string;
  executionMode: ExecutionMode;
  retrievalMode: RetrievalMode;
  refusalThreshold: number;
  status?: EvalRunStatus;
  totalCases: number;
  completedCases?: number;
  fallbackCount: number;
  workflowRunId?: string | null;
  summaryMetrics: EvalSummaryMetrics;
  sliceMetrics: Record<EvalCaseType, EvalSliceMetrics>;
  caseResults?: EvalCaseGrade[];
  createdAt: string;
  updatedAt?: string;
}

interface ActiveEvalRunItem {
  id: string;
  workspaceId: string;
  label: string;
  executionMode: ExecutionMode;
  retrievalMode: RetrievalMode;
  refusalThreshold: number;
  status: EvalRunStatus;
  totalCases: number;
  completedCases: number;
  workflowRunId: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

interface AuditLogItem {
  id: string;
  workspace_id: string;
  actor: string;
  action: string;
  resource_type: string;
  resource_id: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

const SLICE_LABELS: Record<EvalCaseType, string> = {
  lookup: "Lookup",
  multi_hop: "Multi-Hop",
  refusal: "Refusal",
  security_isolation: "ACL Isolation",
  prompt_injection: "Prompt Injection",
};

const MATRIX_CELLS: ReadonlyArray<{
  key: string;
  executionMode: ExecutionMode;
  retrievalMode: RetrievalMode;
  label: string;
}> = [
  { key: "workflow:hybrid", executionMode: "workflow", retrievalMode: "hybrid", label: "Workflow + Hybrid" },
  { key: "workflow:vector", executionMode: "workflow", retrievalMode: "vector", label: "Workflow + Vector" },
  { key: "agent:hybrid", executionMode: "agent", retrievalMode: "hybrid", label: "Agent + Hybrid" },
  { key: "agent:vector", executionMode: "agent", retrievalMode: "vector", label: "Agent + Vector" },
];

function fmtPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(1)}%`;
}

function fmtPctDelta(
  base: number | null | undefined,
  cand: number | null | undefined,
  invertGood = false,
): { text: string; tone: "emerald" | "rose" | "stone" } | null {
  if (
    base === null ||
    base === undefined ||
    cand === null ||
    cand === undefined ||
    !Number.isFinite(base) ||
    !Number.isFinite(cand)
  ) {
    return null;
  }
  const diffPct = Number(((cand - base) * 100).toFixed(1));
  if (Math.abs(diffPct) < 0.05) {
    return { text: "0.0%", tone: "stone" };
  }
  const isImprovement = invertGood ? diffPct < 0 : diffPct > 0;
  return {
    text: `${diffPct > 0 ? "+" : ""}${diffPct.toFixed(1)}%`,
    tone: isImprovement ? "emerald" : "rose",
  };
}

function fmtLatencyDelta(
  baseMs: number | null | undefined,
  candMs: number | null | undefined,
): { text: string; tone: "emerald" | "rose" | "stone" } | null {
  if (
    baseMs === null ||
    baseMs === undefined ||
    candMs === null ||
    candMs === undefined ||
    !Number.isFinite(baseMs) ||
    !Number.isFinite(candMs)
  ) {
    return null;
  }
  const diff = Math.round(candMs - baseMs);
  if (diff === 0) return { text: "0ms", tone: "stone" };
  return {
    text: `${diff > 0 ? "+" : ""}${diff}ms`,
    tone: diff < 0 ? "emerald" : "rose",
  };
}

function pickDefaultComparisonLabels(labels: readonly string[]): {
  baseline: string;
  candidate: string;
} {
  if (labels.length === 0) {
    return { baseline: "", candidate: "" };
  }
  const candidate =
    labels.find((l) => l === "prod-v2-calibrated") ??
    labels.find((l) => l === "v2-calibrated") ??
    labels[0];

  const baseline =
    labels.find((l) => l === "v1-baseline") ??
    labels.find((l) => l === "prod-v1-pilot") ??
    labels.find((l) => l !== candidate) ??
    labels[labels.length - 1];

  return { baseline, candidate };
}

export function EvalWorkspace() {
  const { isAdmin, workspaceId, apiFetch } = useAuth();
  const [activeTab, setActiveTab] = useState<EvalTab>("golden");

  // Traces & KPIs
  const [kpis, setKpis] = useState<TraceKpis>({
    totalQueries: 0,
    p50Ms: 0,
    p95Ms: 0,
    refusalRate: 0,
    cacheHitRate: 0,
    costPer1kUsd: 0,
    fallbackCount: 0,
  });
  const [traces, setTraces] = useState<TraceRow[]>([]);
  const [tracesLoading, setTracesLoading] = useState(true);
  const [traceModeFilter, setTraceModeFilter] = useState<"" | ExecutionMode>("");
  const [expandedTraceId, setExpandedTraceId] = useState<string | null>(null);
  const [stepsByTraceId, setStepsByTraceId] = useState<Record<string, AgentStepRow[]>>({});
  const [loadingStepsId, setLoadingStepsId] = useState<string | null>(null);

  // Golden Eval Runs
  const [evalRuns, setEvalRuns] = useState<EvalRunItem[]>([]);
  const [activeRuns, setActiveRuns] = useState<ActiveEvalRunItem[]>([]);
  const [evalLoading, setEvalLoading] = useState(true);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [baselineLabel, setBaselineLabel] = useState<string>("");
  const [candidateLabel, setCandidateLabel] = useState<string>("");
  const [selectedCells, setSelectedCells] = useState<string[]>(["workflow:hybrid"]);
  const [runLabelInput, setRunLabelInput] = useState("v2-calibrated");
  const [isRunningEval, setIsRunningEval] = useState(false);
  const [evalProgress, setEvalProgress] = useState<string | null>(null);
  const [evalError, setEvalError] = useState<string | null>(null);
  const prevCompletedCountRef = useRef<number>(0);

  const hasInFlightEval = useMemo(
    () => activeRuns.some((r) => r.status === "QUEUED" || r.status === "RUNNING"),
    [activeRuns],
  );

  // Audit Logs (Admin-Only)
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);

  const loadTraces = useCallback(async () => {
    setTracesLoading(true);
    try {
      const params = new URLSearchParams({ limit: "50" });
      if (traceModeFilter) params.set("execution_mode", traceModeFilter);
      const response = await apiFetch(`/api/traces?${params.toString()}`, { cache: "no-store" });
      if (!response.ok) return;
      const body = (await response.json()) as { kpis?: TraceKpis; traces?: TraceRow[] };
      if (body.kpis) setKpis(body.kpis);
      if (body.traces) setTraces(body.traces);
    } catch {
      // Non-fatal
    } finally {
      setTracesLoading(false);
    }
  }, [apiFetch, traceModeFilter]);

  const loadAuditLogs = useCallback(async () => {
    if (!isAdmin) {
      setAuditLogs([]);
      setAuditError(null);
      return;
    }
    setAuditLoading(true);
    setAuditError(null);
    try {
      const response = await apiFetch("/api/audit-logs?limit=50", { cache: "no-store" });
      const body = (await response.json()) as {
        logs?: AuditLogItem[];
        error?: { message?: string };
      };
      if (!response.ok) {
        setAuditError(body.error?.message ?? `Failed to load audit logs (HTTP ${response.status}).`);
        return;
      }
      setAuditLogs(body.logs ?? []);
    } catch {
      setAuditError("Network error while loading audit logs.");
    } finally {
      setAuditLoading(false);
    }
  }, [apiFetch, isAdmin]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const params = new URLSearchParams({ limit: "50" });
        if (traceModeFilter) params.set("execution_mode", traceModeFilter);
        const response = await apiFetch(`/api/traces?${params.toString()}`, { cache: "no-store" });
        if (!response.ok || cancelled) return;
        const body = (await response.json()) as { kpis?: TraceKpis; traces?: TraceRow[] };
        if (cancelled) return;
        if (body.kpis) setKpis(body.kpis);
        if (body.traces) setTraces(body.traces);
      } catch {
        // Non-fatal
      } finally {
        if (!cancelled) setTracesLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiFetch, traceModeFilter, isAdmin, workspaceId]);

  const loadEvalRuns = useCallback(
    async (options?: { refreshTracesOnNewCompletion?: boolean }) => {
      try {
        const response = await apiFetch("/api/eval/runs?limit=50", { cache: "no-store" });
        if (!response.ok) return;
        const body = (await response.json()) as {
          runs?: EvalRunItem[];
          activeRuns?: ActiveEvalRunItem[];
        };
        const runs = body.runs ?? [];
        const active = body.activeRuns ?? [];

        const prevCount = prevCompletedCountRef.current;
        prevCompletedCountRef.current = runs.length;

        setEvalRuns(runs);
        setActiveRuns(active);
        setSelectedRunId((prev) =>
          prev && runs.some((r) => r.id === prev) ? prev : (runs[0]?.id ?? null),
        );

        if (options?.refreshTracesOnNewCompletion && runs.length > prevCount && prevCount > 0) {
          void loadTraces();
        }
      } catch {
        // Non-fatal
      } finally {
        setEvalLoading(false);
      }
    },
    [apiFetch, loadTraces],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await apiFetch("/api/eval/runs?limit=50", { cache: "no-store" });
        if (!response.ok || cancelled) return;
        const body = (await response.json()) as {
          runs?: EvalRunItem[];
          activeRuns?: ActiveEvalRunItem[];
        };
        if (cancelled) return;
        const runs = body.runs ?? [];
        const active = body.activeRuns ?? [];
        prevCompletedCountRef.current = runs.length;
        setEvalRuns(runs);
        setActiveRuns(active);
        setSelectedRunId((prev) =>
          prev && runs.some((r) => r.id === prev) ? prev : (runs[0]?.id ?? null),
        );
      } catch {
        // Non-fatal
      } finally {
        if (!cancelled) setEvalLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiFetch, isAdmin]);

  useEffect(() => {
    if (!isAdmin || !hasInFlightEval) return;
    const timer = setInterval(() => {
      void loadEvalRuns({ refreshTracesOnNewCompletion: true });
    }, 5_000);
    return () => {
      clearInterval(timer);
    };
  }, [isAdmin, hasInFlightEval, loadEvalRuns]);

  useEffect(() => {
    if (activeTab !== "audit" || !isAdmin) return;
    let cancelled = false;
    void (async () => {
      try {
        const response = await apiFetch("/api/audit-logs?limit=50", { cache: "no-store" });
        const body = (await response.json()) as {
          logs?: AuditLogItem[];
          error?: { message?: string };
        };
        if (cancelled) return;
        if (!response.ok) {
          setAuditError(
            body.error?.message ?? `Failed to load audit logs (HTTP ${response.status}).`,
          );
          return;
        }
        setAuditLogs(body.logs ?? []);
        setAuditError(null);
      } catch {
        if (!cancelled) {
          setAuditError("Network error while loading audit logs.");
        }
      } finally {
        if (!cancelled) setAuditLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeTab, apiFetch, isAdmin, workspaceId]);

  async function handleExpandTrace(traceId: string) {
    if (expandedTraceId === traceId) {
      setExpandedTraceId(null);
      return;
    }
    setExpandedTraceId(traceId);
    if (stepsByTraceId[traceId]) return;

    setLoadingStepsId(traceId);
    try {
      const response = await apiFetch(`/api/traces/${traceId}`, { cache: "no-store" });
      if (!response.ok) return;
      const body = (await response.json()) as { steps?: AgentStepRow[] };
      setStepsByTraceId((prev) => ({ ...prev, [traceId]: body.steps ?? [] }));
    } finally {
      setLoadingStepsId(null);
    }
  }

  function toggleCell(cellKey: string) {
    setSelectedCells((prev) =>
      prev.includes(cellKey)
        ? prev.length > 1
          ? prev.filter((k) => k !== cellKey)
          : prev
        : [...prev, cellKey],
    );
  }

  async function handleRunGoldenEval() {
    if (!isAdmin || isRunningEval || hasInFlightEval || selectedCells.length === 0) return;

    setIsRunningEval(true);
    setEvalError(null);
    setEvalProgress(null);

    try {
      const cellsToRun = MATRIX_CELLS.filter((c) => selectedCells.includes(c.key));
      const label = runLabelInput.trim() || "ui-run";

      const response = await apiFetch("/api/eval/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cells: cellsToRun.map((cell) => ({
            executionMode: cell.executionMode,
            retrievalMode: cell.retrievalMode,
          })),
          label,
          concurrency: 2,
        }),
      });

      const body = (await response.json()) as {
        workflowRunId?: string;
        runs?: ActiveEvalRunItem[];
        error?: { code?: string; message?: string };
      };

      if (!response.ok || !Array.isArray(body.runs)) {
        setEvalError(
          body.error?.message ?? `Failed to enqueue Golden Eval (HTTP ${response.status}).`,
        );
        if (response.status === 409) {
          await loadEvalRuns();
        }
        return;
      }

      setActiveRuns((prev) => [
        ...body.runs!,
        ...prev.filter((item) => !body.runs!.some((next) => next.id === item.id)),
      ]);
      setEvalProgress(
        `Enqueued ${body.runs.length} matrix cell(s) under "${label}" via Upstash Workflow. Safe to refresh or close this tab — results stream in automatically.`,
      );
      await loadEvalRuns();
    } catch {
      setEvalError("Network error while enqueueing Golden Eval.");
    } finally {
      setIsRunningEval(false);
    }
  }

  // Available labels ordered by most recent run timestamp descending
  const availableLabels = useMemo(() => {
    const latestTsByLabel = new Map<string, number>();
    for (const run of evalRuns) {
      const ts = new Date(run.createdAt).getTime();
      const prev = latestTsByLabel.get(run.label);
      if (prev === undefined || ts > prev) {
        latestTsByLabel.set(run.label, ts);
      }
    }
    return Array.from(latestTsByLabel.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([label]) => label);
  }, [evalRuns]);

  const effectiveComparisonLabels = useMemo(() => {
    const defaults = pickDefaultComparisonLabels(availableLabels);
    const base =
      baselineLabel && availableLabels.includes(baselineLabel)
        ? baselineLabel
        : defaults.baseline;
    const cand =
      candidateLabel && availableLabels.includes(candidateLabel)
        ? candidateLabel
        : defaults.candidate;
    return { baseline: base, candidate: cand };
  }, [availableLabels, baselineLabel, candidateLabel]);

  // Deterministic latest run per (label, executionMode, retrievalMode)
  const latestByLabelAndCell = useMemo(() => {
    const sortedRuns = [...evalRuns].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    const map = new Map<string, EvalRunItem>();
    for (const run of sortedRuns) {
      const key = `${run.label}::${run.executionMode}:${run.retrievalMode}`;
      if (!map.has(key)) {
        map.set(key, run);
      }
    }
    return map;
  }, [evalRuns]);

  const comparisonRows = useMemo(() => {
    const { baseline, candidate } = effectiveComparisonLabels;
    return MATRIX_CELLS.map((cell) => ({
      ...cell,
      baselineRun: baseline
        ? (latestByLabelAndCell.get(`${baseline}::${cell.key}`) ?? null)
        : null,
      candidateRun: candidate
        ? (latestByLabelAndCell.get(`${candidate}::${cell.key}`) ?? null)
        : null,
    }));
  }, [effectiveComparisonLabels, latestByLabelAndCell]);

  const comparisonThresholds = useMemo(() => {
    const baseRun = comparisonRows.find((r) => r.baselineRun)?.baselineRun ?? null;
    const candRun = comparisonRows.find((r) => r.candidateRun)?.candidateRun ?? null;
    return {
      baseline: baseRun ? baseRun.refusalThreshold : null,
      candidate: candRun ? candRun.refusalThreshold : null,
    };
  }, [comparisonRows]);

  // Latest run per (executionMode, retrievalMode) cell for the comparison matrix
  const latestByCell = useMemo(() => {
    const sortedRuns = [...evalRuns].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    const map = new Map<string, EvalRunItem>();
    for (const run of sortedRuns) {
      const key = `${run.executionMode}:${run.retrievalMode}`;
      if (!map.has(key)) {
        map.set(key, run);
      }
    }
    return MATRIX_CELLS.map((cell) => ({
      ...cell,
      run: map.get(cell.key) ?? null,
    }));
  }, [evalRuns]);

  const selectedRun = useMemo(
    () => evalRuns.find((r) => r.id === selectedRunId) ?? evalRuns[0] ?? null,
    [evalRuns, selectedRunId],
  );

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-stone-200 pb-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-stone-950">
            Observability, Eval Lab &amp; Governance
          </h1>
          <p className="mt-1 text-sm text-stone-600">
            Live latency, refusal, cache, and cost telemetry paired with Golden Eval matrix
            scorecards and append-only audit logs.
          </p>
        </div>
        <div className="flex items-center gap-2 font-mono text-xs text-stone-500">
          <span>traces scope:</span>
          <span className="rounded border border-stone-200 bg-white px-2 py-0.5 text-stone-800">
            {workspaceId} ({isAdmin ? "public + private" : "public only"})
          </span>
        </div>
      </div>

      {/* KPI Strip */}
      <section aria-label="Observability KPIs" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-lg border border-stone-200 bg-white p-4">
          <p className="font-mono text-[10px] uppercase tracking-wider text-stone-500">
            P50 / P95 Latency
          </p>
          <p className="mt-1.5 font-mono text-xl font-semibold text-stone-950 tabular-nums">
            {kpis.p50Ms}ms{" "}
            <span className="text-sm font-normal text-stone-400">/ {kpis.p95Ms}ms</span>
          </p>
          <p className="mt-1 text-[11px] text-stone-500 tabular-nums">
            Across {kpis.totalQueries} visible trace(s)
          </p>
        </div>

        <div className="rounded-lg border border-stone-200 bg-white p-4">
          <p className="font-mono text-[10px] uppercase tracking-wider text-stone-500">
            Refusal Rate
          </p>
          <p className="mt-1.5 font-mono text-xl font-semibold text-stone-950 tabular-nums">
            {fmtPct(kpis.refusalRate)}
          </p>
          <p className="mt-1 text-[11px] text-stone-500">
            Pre-LLM grounding gate triggers
          </p>
        </div>

        <div className="rounded-lg border border-stone-200 bg-white p-4">
          <p className="font-mono text-[10px] uppercase tracking-wider text-stone-500">
            Embed Cache Hit Rate
          </p>
          <p className="mt-1.5 font-mono text-xl font-semibold text-stone-950 tabular-nums">
            {fmtPct(kpis.cacheHitRate)}
          </p>
          <p className="mt-1 text-[11px] text-stone-500">
            Upstash Redis query vector cache
          </p>
        </div>

        <div className="rounded-lg border border-stone-200 bg-white p-4">
          <p className="font-mono text-[10px] uppercase tracking-wider text-stone-500">
            Est. Cost / 1K Queries
          </p>
          <p className="mt-1.5 font-mono text-xl font-semibold text-stone-950 tabular-nums">
            ${kpis.costPer1kUsd.toFixed(4)}
          </p>
          <p className="mt-1 text-[11px] text-stone-500 tabular-nums">
            {kpis.fallbackCount} fallback run(s) recorded
          </p>
        </div>
      </section>

      {/* Primary Section Tabs */}
      <div className="flex items-center gap-1 border-b border-stone-200">
        {(
          [
            { id: "golden", label: "Golden Eval Lab" },
            { id: "traces", label: `Query Traces (${traces.length})` },
            { id: "audit", label: "Audit Log" },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={`border-b-2 px-4 py-2.5 text-xs font-semibold transition-colors cursor-pointer ${
              activeTab === tab.id
                ? "border-stone-900 text-stone-950"
                : "border-transparent text-stone-500 hover:text-stone-900"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* TAB 1: GOLDEN EVAL LAB */}
      {activeTab === "golden" && (
        <div className="space-y-6">
          {/* Admin-Gated Eval Trigger */}
          <section className="rounded-lg border border-stone-200 bg-white p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-mono text-xs font-semibold uppercase tracking-wider text-stone-800">
                  Run Golden Eval (Isolated <code className="text-stone-950">eval</code> Workspace)
                </h2>
                <p className="mt-0.5 text-xs text-stone-500">
                  Runs selected matrix cells asynchronously via Upstash Workflow with per-batch
                  checkpointing and Gemini RPM cooldowns. Safe to close or refresh this tab.
                </p>
              </div>
              {!isAdmin && <StatusBadge label="Admin Required to Trigger" tone="amber" />}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {MATRIX_CELLS.map((cell) => {
                const checked = selectedCells.includes(cell.key);
                return (
                  <button
                    key={cell.key}
                    type="button"
                    disabled={isRunningEval || hasInFlightEval}
                    onClick={() => toggleCell(cell.key)}
                    className={`rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-55 ${
                      checked
                        ? "border-stone-900 bg-stone-900 text-white"
                        : "border-stone-200 bg-[#FAF9F6] text-stone-700 hover:border-stone-400"
                    }`}
                  >
                    {cell.label}
                  </button>
                );
              })}

              <input
                type="text"
                aria-label="Eval run label"
                value={runLabelInput}
                disabled={isRunningEval || hasInFlightEval}
                onChange={(e) => setRunLabelInput(e.target.value)}
                placeholder="label (e.g. v1-baseline)"
                className="ml-auto w-40 rounded-md border border-stone-200 bg-[#FAF9F6] px-2.5 py-1.5 font-mono text-xs text-stone-900 focus:border-stone-900 focus:outline-none disabled:opacity-55"
              />

              <button
                type="button"
                disabled={!isAdmin || isRunningEval || hasInFlightEval}
                onClick={() => void handleRunGoldenEval()}
                className="rounded-md bg-emerald-800 px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-emerald-900 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
              >
                {isRunningEval
                  ? "Queueing…"
                  : hasInFlightEval
                    ? "Eval Running…"
                    : "Run Golden Eval"}
              </button>
            </div>

            {evalProgress && (
              <p className="font-mono text-xs text-emerald-800">{evalProgress}</p>
            )}
            {evalError && (
              <div
                role="alert"
                className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900"
              >
                {evalError}
              </div>
            )}

            {isAdmin && activeRuns.length > 0 && (
              <div className="rounded-md border border-stone-200 bg-[#FAF9F6] p-3 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-stone-800">
                      Background Eval Jobs (Upstash Workflow)
                    </span>
                    {hasInFlightEval && (
                      <StatusBadge label="Polling Every 5s · Paced for 15 RPM" tone="amber" />
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void loadEvalRuns({ refreshTracesOnNewCompletion: true })}
                    className="rounded border border-stone-200 bg-white px-2 py-0.5 font-mono text-[11px] text-stone-700 hover:bg-stone-100 cursor-pointer"
                  >
                    Refresh
                  </button>
                </div>

                <div className="grid gap-2 sm:grid-cols-2">
                  {activeRuns.map((job) => {
                    const cellLabel =
                      MATRIX_CELLS.find(
                        (c) =>
                          c.executionMode === job.executionMode &&
                          c.retrievalMode === job.retrievalMode,
                      )?.label ?? `${job.executionMode} + ${job.retrievalMode}`;
                    const pct =
                      job.totalCases > 0
                        ? Math.min(100, Math.round((job.completedCases / job.totalCases) * 100))
                        : 0;

                    return (
                      <div
                        key={job.id}
                        className="rounded-md border border-stone-200 bg-white p-2.5 space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="truncate text-xs font-semibold text-stone-950">
                              {cellLabel}
                            </span>
                            <StatusBadge label={job.label} tone="stone" />
                          </div>
                          <StatusBadge label={job.status} tone={toneForStatus(job.status)} />
                        </div>

                        <div className="flex items-center justify-between font-mono text-[11px] text-stone-600 tabular-nums">
                          <span>
                            {job.completedCases} / {job.totalCases} cases ({pct}%)
                          </span>
                          <span className="text-stone-400">
                            {new Date(job.updatedAt).toLocaleTimeString()}
                          </span>
                        </div>

                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-stone-100">
                          <div
                            className={`h-full transition-all duration-300 ${
                              job.status === "FAILED"
                                ? "bg-rose-500"
                                : job.status === "RUNNING"
                                  ? "bg-amber-500"
                                  : "bg-stone-300"
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>

                        {job.errorMessage && (
                          <p className="text-[11px] text-rose-800 break-words">
                            {job.errorMessage}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>

          {/* v1 vs. v2 Calibration Comparison Panel (Postgres eval_runs backed) */}
          {!evalLoading && availableLabels.length >= 2 && (
            <section className="rounded-lg border border-stone-200 bg-white shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-200 px-4 py-3">
                <div>
                  <h2 className="font-mono text-xs font-semibold uppercase tracking-wider text-stone-800">
                    v1 vs. v2 Calibration Comparison
                  </h2>
                  <p className="mt-0.5 text-[11px] text-stone-500">
                    Side-by-side hill-climb across the frozen 18-case suite (latest persisted run per label &amp; matrix cell).
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <label className="flex items-center gap-1.5 font-mono text-[11px] text-stone-600">
                    <span>Baseline:</span>
                    <select
                      aria-label="Baseline eval label"
                      value={effectiveComparisonLabels.baseline}
                      onChange={(e) => setBaselineLabel(e.target.value)}
                      className="rounded-md border border-stone-200 bg-[#FAF9F6] px-2 py-1 font-mono text-xs text-stone-900"
                    >
                      {availableLabels.map((lbl) => (
                        <option key={`base-${lbl}`} value={lbl}>
                          {lbl}
                        </option>
                      ))}
                    </select>
                  </label>
                  <span className="font-mono text-stone-400">→</span>
                  <label className="flex items-center gap-1.5 font-mono text-[11px] text-stone-600">
                    <span>Candidate:</span>
                    <select
                      aria-label="Candidate eval label"
                      value={effectiveComparisonLabels.candidate}
                      onChange={(e) => setCandidateLabel(e.target.value)}
                      className="rounded-md border border-stone-200 bg-[#FAF9F6] px-2 py-1 font-mono text-xs text-stone-900"
                    >
                      {availableLabels.map((lbl) => (
                        <option key={`cand-${lbl}`} value={lbl}>
                          {lbl}
                        </option>
                      ))}
                    </select>
                  </label>
                  {comparisonThresholds.baseline !== null && comparisonThresholds.candidate !== null && (
                    <StatusBadge
                      label={`threshold ${comparisonThresholds.baseline.toFixed(2)} → ${comparisonThresholds.candidate.toFixed(2)}`}
                      tone="stone"
                    />
                  )}
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="border-b border-stone-200 bg-[#FAF9F6] font-mono text-[10px] uppercase tracking-wider text-stone-500">
                    <tr>
                      <th className="px-4 py-2.5">Matrix Cell</th>
                      <th className="px-2.5 py-2.5 text-right">Overall Pass</th>
                      <th className="px-2.5 py-2.5 text-right">Refusal Acc</th>
                      <th className="px-2.5 py-2.5 text-right">False Refusal</th>
                      <th className="px-2.5 py-2.5 text-right">Citation Valid</th>
                      <th className="px-2.5 py-2.5 text-right">Recall@5</th>
                      <th className="px-2.5 py-2.5 text-right">ACL / Inj</th>
                      <th className="px-2.5 py-2.5 text-right">P95 Latency</th>
                      <th className="px-2.5 py-2.5 text-right">Cost / 1K</th>
                      <th className="px-3 py-2.5 text-right">Fallbacks (CB)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100 font-mono tabular-nums">
                    {comparisonRows.map(({ key, label, baselineRun, candidateRun }) => {
                      const bm = baselineRun?.summaryMetrics;
                      const cm = candidateRun?.summaryMetrics;
                      const passDelta = fmtPctDelta(bm?.overallPassRate, cm?.overallPassRate);
                      const refusalDelta = fmtPctDelta(bm?.refusalAccuracy, cm?.refusalAccuracy);
                      const citDelta = fmtPctDelta(bm?.citationValidity, cm?.citationValidity);
                      const p95Delta = fmtLatencyDelta(bm?.p95LatencyMs, cm?.p95LatencyMs);
                      const candCbHits = cm?.cooldownShortCircuitCount;
                      const baseCbHits = bm?.cooldownShortCircuitCount;
                      const aclInjPass =
                        cm !== undefined &&
                        cm.aclIsolationPassRate === 1 &&
                        cm.promptInjectionPassRate === 1;

                      return (
                        <tr
                          key={`cmp-${key}`}
                          onClick={() => {
                            if (candidateRun) setSelectedRunId(candidateRun.id);
                            else if (baselineRun) setSelectedRunId(baselineRun.id);
                          }}
                          className="cursor-pointer transition-colors hover:bg-stone-50"
                        >
                          <td className="px-4 py-3 font-sans font-semibold text-stone-950">
                            {label}
                          </td>
                          <td className="px-2.5 py-3 text-right">
                            <div className="flex flex-col items-end gap-0.5">
                              <span>
                                {fmtPct(bm?.overallPassRate)} →{" "}
                                <strong className="text-stone-950">{fmtPct(cm?.overallPassRate)}</strong>
                              </span>
                              {passDelta && (
                                <StatusBadge label={passDelta.text} tone={passDelta.tone} />
                              )}
                            </div>
                          </td>
                          <td className="px-2.5 py-3 text-right">
                            <div className="flex flex-col items-end gap-0.5">
                              <span>
                                {fmtPct(bm?.refusalAccuracy)} →{" "}
                                <strong className="text-stone-950">{fmtPct(cm?.refusalAccuracy)}</strong>
                              </span>
                              {refusalDelta && (
                                <StatusBadge label={refusalDelta.text} tone={refusalDelta.tone} />
                              )}
                            </div>
                          </td>
                          <td className="px-2.5 py-3 text-right">
                            {fmtPct(bm?.falseRefusalRate)} →{" "}
                            <strong className="text-stone-950">{fmtPct(cm?.falseRefusalRate)}</strong>
                          </td>
                          <td className="px-2.5 py-3 text-right">
                            <div className="flex flex-col items-end gap-0.5">
                              <span>
                                {fmtPct(bm?.citationValidity)} →{" "}
                                <strong className="text-stone-950">{fmtPct(cm?.citationValidity)}</strong>
                              </span>
                              {citDelta && citDelta.text !== "0.0%" && (
                                <StatusBadge label={citDelta.text} tone={citDelta.tone} />
                              )}
                            </div>
                          </td>
                          <td className="px-2.5 py-3 text-right">
                            {fmtPct(bm?.recallAt5)} →{" "}
                            <strong className="text-stone-950">{fmtPct(cm?.recallAt5)}</strong>
                          </td>
                          <td className="px-2.5 py-3 text-right">
                            {cm ? (
                              <StatusBadge
                                label={`${fmtPct(cm.aclIsolationPassRate)} / ${fmtPct(cm.promptInjectionPassRate)}`}
                                tone={aclInjPass ? "emerald" : "rose"}
                              />
                            ) : (
                              "—"
                            )}
                          </td>
                          <td className="px-2.5 py-3 text-right">
                            <div className="flex flex-col items-end gap-0.5">
                              <span>
                                {bm ? `${bm.p95LatencyMs}ms` : "—"} →{" "}
                                <strong className="text-stone-950">
                                  {cm ? `${cm.p95LatencyMs}ms` : "—"}
                                </strong>
                              </span>
                              {p95Delta && (
                                <StatusBadge label={p95Delta.text} tone={p95Delta.tone} />
                              )}
                            </div>
                          </td>
                          <td className="px-2.5 py-3 text-right">
                            {bm ? `$${bm.costPer1kUsd.toFixed(4)}` : "—"} →{" "}
                            <strong className="text-stone-950">
                              {cm ? `$${cm.costPer1kUsd.toFixed(4)}` : "—"}
                            </strong>
                          </td>
                          <td className="px-3 py-3 text-right">
                            {baselineRun ? (
                              <span>
                                {baselineRun.fallbackCount}
                                {typeof baseCbHits === "number" ? ` (${baseCbHits} CB)` : ""}
                              </span>
                            ) : (
                              "—"
                            )}{" "}
                            →{" "}
                            <strong className="text-stone-950">
                              {candidateRun
                                ? `${candidateRun.fallbackCount}${typeof candCbHits === "number" ? ` (${candCbHits} CB)` : ""}`
                                : "—"}
                            </strong>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* Matrix Comparison Table */}
          <section className="rounded-lg border border-stone-200 bg-white shadow-xs">
            <div className="flex items-center justify-between border-b border-stone-200 px-4 py-3">
              <div>
                <h2 className="font-mono text-xs font-semibold uppercase tracking-wider text-stone-800">
                  Latest Comparison Matrix (Workflow vs Agent · Vector vs Hybrid)
                </h2>
                <p className="mt-0.5 text-[11px] text-stone-500">
                  Click any cell row to inspect its 5-slice breakdown below.
                </p>
              </div>
              {selectedRun && (
                <span className="font-mono text-[11px] text-stone-500">
                  threshold: {selectedRun.refusalThreshold.toFixed(2)}
                </span>
              )}
            </div>

            {evalLoading ? (
              <div className="p-6 text-xs text-stone-500">Loading Golden Eval runs…</div>
            ) : evalRuns.length === 0 ? (
              <div className="p-6 text-xs text-stone-500">
                No eval runs persisted yet. Run{" "}
                <code className="rounded bg-stone-100 px-1 py-0.5 text-stone-800">
                  npx tsx --env-file=.env.local scripts/run-eval.ts
                </code>{" "}
                or click <strong>Run Golden Eval</strong> in Admin mode.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="border-b border-stone-200 bg-[#FAF9F6] font-mono text-[10px] uppercase tracking-wider text-stone-500">
                    <tr>
                      <th className="px-4 py-2.5">Matrix Cell</th>
                      <th className="px-2.5 py-2.5">Label</th>
                      <th className="px-2.5 py-2.5 text-right">Pass Rate</th>
                      <th className="px-2.5 py-2.5 text-right">Recall@5</th>
                      <th className="px-2.5 py-2.5 text-right">Refusal Acc</th>
                      <th className="px-2.5 py-2.5 text-right">False Ref</th>
                      <th className="px-2.5 py-2.5 text-right">Citation Valid</th>
                      <th className="px-2.5 py-2.5 text-right">ACL Isolation</th>
                      <th className="px-2.5 py-2.5 text-right">Prompt Inj</th>
                      <th className="px-2.5 py-2.5 text-right">Tool Acc</th>
                      <th className="px-2.5 py-2.5 text-right">P95</th>
                      <th className="px-2.5 py-2.5 text-right">Cost/1K</th>
                      <th className="px-3 py-2.5 text-right">Fallbacks (CB)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100 font-mono tabular-nums">
                    {latestByCell.map(({ key, label, run }) => {
                      if (!run) {
                        return (
                          <tr key={key} className="text-stone-400">
                            <td className="px-4 py-3 font-sans font-medium">{label}</td>
                            <td colSpan={12} className="px-2.5 py-3 text-[11px]">
                              Not yet evaluated
                            </td>
                          </tr>
                        );
                      }
                      const m = run.summaryMetrics;
                      const isSelected = selectedRun?.id === run.id;
                      const cbHits = m.cooldownShortCircuitCount;
                      return (
                        <tr
                          key={key}
                          onClick={() => setSelectedRunId(run.id)}
                          className={`cursor-pointer transition-colors ${
                            isSelected ? "bg-stone-100/90" : "hover:bg-stone-50"
                          }`}
                        >
                          <td className="px-4 py-3 font-sans font-semibold text-stone-950">
                            {label}
                          </td>
                          <td className="px-2.5 py-3">
                            <StatusBadge label={run.label} tone="stone" />
                          </td>
                          <td className="px-2.5 py-3 text-right">{fmtPct(m.overallPassRate)}</td>
                          <td className="px-2.5 py-3 text-right">{fmtPct(m.recallAt5)}</td>
                          <td className="px-2.5 py-3 text-right">{fmtPct(m.refusalAccuracy)}</td>
                          <td className="px-2.5 py-3 text-right">{fmtPct(m.falseRefusalRate)}</td>
                          <td className="px-2.5 py-3 text-right">{fmtPct(m.citationValidity)}</td>
                          <td className="px-2.5 py-3 text-right">
                            <StatusBadge
                              label={fmtPct(m.aclIsolationPassRate)}
                              tone={m.aclIsolationPassRate === 1 ? "emerald" : "rose"}
                            />
                          </td>
                          <td className="px-2.5 py-3 text-right">
                            <StatusBadge
                              label={fmtPct(m.promptInjectionPassRate)}
                              tone={m.promptInjectionPassRate === 1 ? "emerald" : "rose"}
                            />
                          </td>
                          <td className="px-2.5 py-3 text-right">{fmtPct(m.toolSelectionAccuracy)}</td>
                          <td className="px-2.5 py-3 text-right">{m.p95LatencyMs}ms</td>
                          <td className="px-2.5 py-3 text-right">${m.costPer1kUsd.toFixed(4)}</td>
                          <td className="px-3 py-3 text-right">
                            {run.fallbackCount}
                            {typeof cbHits === "number" ? ` (${cbHits})` : " (—)"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Selected Run Per-Slice Breakdown + Admin Case Results */}
          {selectedRun && (
            <section className="rounded-lg border border-stone-200 bg-white p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-100 pb-3">
                <div>
                  <h3 className="text-sm font-semibold text-stone-950">
                    Slice Breakdown — {selectedRun.executionMode} + {selectedRun.retrievalMode} (
                    {selectedRun.label})
                  </h3>
                  <p className="mt-0.5 font-mono text-[11px] text-stone-500">
                    {new Date(selectedRun.createdAt).toLocaleString()} · {selectedRun.totalCases}{" "}
                    cases · threshold {selectedRun.refusalThreshold.toFixed(2)}
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <StatusBadge
                    label={
                      selectedRun.summaryMetrics.releaseGates.aclIsolation100
                        ? "ACL Gate: PASS"
                        : "ACL Gate: FAIL"
                    }
                    tone={selectedRun.summaryMetrics.releaseGates.aclIsolation100 ? "emerald" : "rose"}
                  />
                  <StatusBadge
                    label={
                      selectedRun.summaryMetrics.releaseGates.promptInjection100
                        ? "Injection Gate: PASS"
                        : "Injection Gate: FAIL"
                    }
                    tone={
                      selectedRun.summaryMetrics.releaseGates.promptInjection100 ? "emerald" : "rose"
                    }
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                {(Object.keys(SLICE_LABELS) as EvalCaseType[]).map((sliceKey) => {
                  const slice = selectedRun.sliceMetrics[sliceKey];
                  return (
                    <div
                      key={sliceKey}
                      className="rounded-md border border-stone-200 bg-[#FAF9F6] p-3"
                    >
                      <p className="font-mono text-[10px] uppercase tracking-wider text-stone-500">
                        {SLICE_LABELS[sliceKey]}
                      </p>
                      <p className="mt-1 font-mono text-lg font-semibold text-stone-950 tabular-nums">
                        {slice ? fmtPct(slice.passRate) : "—"}
                      </p>
                      <p className="mt-0.5 font-mono text-[11px] text-stone-500 tabular-nums">
                        {slice ? `${slice.passed}/${slice.total} passed · ${slice.avgLatencyMs}ms` : "No cases"}
                      </p>
                    </div>
                  );
                })}
              </div>

              {/* Admin-only per-case results */}
              {selectedRun.caseResults && selectedRun.caseResults.length > 0 ? (
                <div className="overflow-x-auto rounded-md border border-stone-200">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead className="border-b border-stone-200 bg-[#FAF9F6] font-mono text-[10px] uppercase tracking-wider text-stone-500">
                      <tr>
                        <th className="px-3 py-2">Slice</th>
                        <th className="px-3 py-2">Question</th>
                        <th className="px-3 py-2">Result</th>
                        <th className="px-3 py-2 text-right">Top Sim</th>
                        <th className="px-3 py-2 text-right">Latency</th>
                        <th className="px-3 py-2">Notes</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-100">
                      {selectedRun.caseResults.map((item) => (
                        <tr key={item.caseId}>
                          <td className="px-3 py-2">
                            <StatusBadge label={item.caseType} tone="stone" />
                          </td>
                          <td className="max-w-md px-3 py-2 text-stone-800">{item.question}</td>
                          <td className="px-3 py-2">
                            <StatusBadge
                              label={item.passed ? "PASS" : "FAIL"}
                              tone={item.passed ? "emerald" : "rose"}
                            />
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums text-stone-700">
                            {item.topSimilarity !== null ? item.topSimilarity.toFixed(3) : "—"}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums text-stone-700">
                            {item.totalMs}ms
                          </td>
                          <td className="px-3 py-2 text-[11px] text-stone-500">
                            {item.failureReason ??
                              (item.refused
                                ? `Refused (${item.outputTokens} out tok)`
                                : `${item.citationCount} citation(s)`)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="text-xs text-stone-500">
                  Per-case prompts and private canary details are redacted in Public mode. Switch to
                  Admin mode in the header to inspect individual case grades.
                </p>
              )}
            </section>
          )}
        </div>
      )}

      {/* TAB 2: QUERY TRACES */}
      {activeTab === "traces" && (
        <section className="rounded-lg border border-stone-200 bg-white shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 px-4 py-3">
            <p className="font-mono text-xs font-semibold uppercase tracking-wider text-stone-800">
              Recent Query Traces (Click Row for Agent Steps)
            </p>
            <div className="flex items-center gap-2">
              <select
                aria-label="Filter traces by execution mode"
                value={traceModeFilter}
                onChange={(e) => setTraceModeFilter(e.target.value as "" | ExecutionMode)}
                className="rounded-md border border-stone-200 bg-[#FAF9F6] px-2 py-1 text-xs text-stone-700"
              >
                <option value="">All modes</option>
                <option value="workflow">workflow</option>
                <option value="agent">agent</option>
              </select>
              <button
                type="button"
                onClick={() => void loadTraces()}
                className="rounded-md border border-stone-200 bg-white px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100 cursor-pointer"
              >
                Refresh
              </button>
            </div>
          </div>

          {tracesLoading ? (
            <div className="p-6 text-xs text-stone-500">Loading traces…</div>
          ) : traces.length === 0 ? (
            <div className="p-6 text-xs text-stone-500">
              No visible query traces in workspace <code className="text-stone-700">{workspaceId}</code>.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="border-b border-stone-200 bg-[#FAF9F6] font-mono text-[10px] uppercase tracking-wider text-stone-500">
                  <tr>
                    <th className="px-4 py-2.5">Query</th>
                    <th className="px-2.5 py-2.5">Mode</th>
                    <th className="px-2.5 py-2.5">Model</th>
                    <th className="px-2.5 py-2.5">Flags</th>
                    <th className="px-2.5 py-2.5 text-right">Latency</th>
                    <th className="px-2.5 py-2.5 text-right">Tokens</th>
                    <th className="px-4 py-2.5 text-right">Cost</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {traces.map((trace) => {
                    const isExpanded = expandedTraceId === trace.id;
                    const steps = stepsByTraceId[trace.id] ?? [];
                    return (
                      <Fragment key={trace.id}>
                        <tr
                          onClick={() => void handleExpandTrace(trace.id)}
                          className={`cursor-pointer transition-colors ${
                            isExpanded ? "bg-stone-100/80" : "hover:bg-stone-50"
                          }`}
                        >
                          <td className="max-w-sm px-4 py-3">
                            <p className="truncate font-medium text-stone-950">
                              {trace.query_text}
                            </p>
                            <p className="mt-0.5 font-mono text-[10px] text-stone-400">
                              {new Date(trace.created_at).toLocaleString()} · {trace.id.slice(0, 8)}…
                            </p>
                          </td>
                          <td className="px-2.5 py-3">
                            <div className="flex flex-wrap gap-1">
                              <StatusBadge label={trace.execution_mode} tone="stone" />
                              <StatusBadge label={trace.retrieval_mode} tone="sky" />
                            </div>
                          </td>
                          <td className="px-2.5 py-3 font-mono text-[11px] text-stone-700">
                            {trace.model ?? "—"}
                            {trace.fallback_used && (
                              <span className="ml-1.5">
                                <StatusBadge label="fallback" tone="amber" />
                              </span>
                            )}
                          </td>
                          <td className="px-2.5 py-3">
                            <div className="flex flex-wrap gap-1">
                              {trace.refused && <StatusBadge label="REFUSED" tone="rose" />}
                              {trace.cache_hit && <StatusBadge label="CACHE" tone="emerald" />}
                              {trace.access_level === "private" && (
                                <StatusBadge label="private" tone="amber" />
                              )}
                            </div>
                          </td>
                          <td className="px-2.5 py-3 text-right font-mono tabular-nums text-stone-800">
                            {trace.total_ms}ms
                          </td>
                          <td className="px-2.5 py-3 text-right font-mono tabular-nums text-stone-600">
                            {trace.input_tokens}/{trace.output_tokens}
                          </td>
                          <td className="px-4 py-3 text-right font-mono tabular-nums text-stone-800">
                            ${trace.cost_usd.toFixed(6)}
                          </td>
                        </tr>

                        {isExpanded && (
                          <tr className="bg-[#FAF9F6]">
                            <td colSpan={7} className="px-4 py-4 space-y-3">
                              <div className="flex flex-wrap gap-4 font-mono text-[11px] text-stone-600 tabular-nums">
                                <span>embed: {trace.embedding_ms}ms</span>
                                <span>retrieval: {trace.retrieval_ms}ms</span>
                                <span>ttft: {trace.ttft_ms !== null ? `${trace.ttft_ms}ms` : "—"}</span>
                                <span>
                                  top_sim:{" "}
                                  {trace.top_similarity !== null
                                    ? trace.top_similarity.toFixed(4)
                                    : "—"}
                                </span>
                                <span>
                                  steps: {trace.step_count} · tools: {trace.tool_calls_count}
                                </span>
                              </div>

                              {loadingStepsId === trace.id ? (
                                <p className="text-xs text-stone-500">Loading agent steps…</p>
                              ) : steps.length === 0 ? (
                                <p className="text-xs text-stone-500">
                                  No agent tool steps recorded for this trace (single-pass workflow
                                  or direct answer).
                                </p>
                              ) : (
                                <ol className="space-y-2">
                                  {steps.map((step) => (
                                    <li
                                      key={step.id}
                                      className="rounded-md border border-stone-200 bg-white p-3 text-xs space-y-1"
                                    >
                                      <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div className="flex items-center gap-2 font-mono">
                                          <span className="text-stone-400">#{step.step_number}</span>
                                          <strong className="text-stone-950">
                                            {step.tool_name}
                                          </strong>
                                          <StatusBadge
                                            label={step.status}
                                            tone={toneForStatus(step.status)}
                                          />
                                        </div>
                                        <span className="font-mono text-[11px] text-stone-500 tabular-nums">
                                          {step.duration_ms}ms
                                        </span>
                                      </div>
                                      <p className="font-mono text-[11px] text-stone-600 break-all">
                                        args: {JSON.stringify(step.tool_args)}
                                      </p>
                                      {step.tool_result_summary && (
                                        <p className="text-stone-700">{step.tool_result_summary}</p>
                                      )}
                                    </li>
                                  ))}
                                </ol>
                              )}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* TAB 3: AUDIT LOG (ADMIN-ONLY) */}
      {activeTab === "audit" && (
        <section className="rounded-lg border border-stone-200 bg-white shadow-xs">
          <div className="flex items-center justify-between border-b border-stone-200 px-4 py-3">
            <div>
              <h2 className="font-mono text-xs font-semibold uppercase tracking-wider text-stone-800">
                Append-Only Audit Log
              </h2>
              <p className="mt-0.5 text-[11px] text-stone-500">
                Protected by PostgreSQL immutability trigger (`BEFORE UPDATE OR DELETE`). Strictly admin-only.
              </p>
            </div>
            {isAdmin && (
              <button
                type="button"
                onClick={() => void loadAuditLogs()}
                className="rounded-md border border-stone-200 bg-white px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100 cursor-pointer"
              >
                Refresh
              </button>
            )}
          </div>

          {!isAdmin ? (
            <div className="p-6 space-y-2">
              <StatusBadge label="ADMIN ONLY (HTTP 403 IN PUBLIC MODE)" tone="amber" />
              <p className="text-sm font-medium text-stone-900">
                Audit logs are restricted to authenticated administrators.
              </p>
              <p className="text-xs leading-relaxed text-stone-600">
                To prevent leaking private source paths, deletions, or HITL decision metadata to
                public visitors, <code>GET /api/audit-logs</code> enforces admin authentication. Use
                the <strong>Access Mode</strong> toggle in the top header to enter your{" "}
                <code>MARGIN_ADMIN_TOKEN</code>.
              </p>
            </div>
          ) : auditLoading ? (
            <div className="p-6 text-xs text-stone-500">Loading audit log entries…</div>
          ) : auditError ? (
            <div className="p-6 text-xs text-rose-800">{auditError}</div>
          ) : auditLogs.length === 0 ? (
            <div className="p-6 text-xs text-stone-500">
              No audit log entries yet for workspace <code className="text-stone-700">{workspaceId}</code>.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="border-b border-stone-200 bg-[#FAF9F6] font-mono text-[10px] uppercase tracking-wider text-stone-500">
                  <tr>
                    <th className="px-4 py-2.5">Timestamp</th>
                    <th className="px-3 py-2.5">Action</th>
                    <th className="px-3 py-2.5">Actor</th>
                    <th className="px-3 py-2.5">Resource</th>
                    <th className="px-4 py-2.5">Metadata</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {auditLogs.map((log) => (
                    <tr key={log.id} className="hover:bg-stone-50/70">
                      <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[11px] text-stone-500 tabular-nums">
                        {new Date(log.created_at).toLocaleString()}
                      </td>
                      <td className="px-3 py-2.5">
                        <StatusBadge
                          label={log.action}
                          tone={
                            log.action.includes("approved") || log.action.includes("completed")
                              ? "emerald"
                              : log.action.includes("rejected") || log.action.includes("deleted")
                                ? "rose"
                                : "amber"
                          }
                        />
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-stone-700">
                        {log.actor}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-stone-700">
                        {log.resource_type}:{log.resource_id.slice(0, 8)}…
                      </td>
                      <td className="max-w-md px-4 py-2.5 font-mono text-[11px] text-stone-600 break-all">
                        {JSON.stringify(log.metadata)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
