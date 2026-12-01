"use client";

import { useState } from "react";

import type { DecisionMemoRow } from "@/lib/ask/sse";

import { useAuth } from "../auth-context";
import { StatusBadge, toneForStatus } from "../ui/status-badge";

export interface MemoPanelProps {
  memos: readonly DecisionMemoRow[];
  isLoading: boolean;
  onMemoUpdated: (memo: DecisionMemoRow, auditAction: string) => void;
  auditConfirmations: Readonly<Record<string, string>>;
}

export function MemoPanel({
  memos,
  isLoading,
  onMemoUpdated,
  auditConfirmations,
}: MemoPanelProps) {
  const { isAdmin, apiFetch } = useAuth();
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [errorByMemoId, setErrorByMemoId] = useState<Record<string, string>>({});

  async function handleDecision(memoId: string, decision: "APPROVED" | "REJECTED") {
    setSubmittingId(memoId);
    setErrorByMemoId((prev) => {
      const next = { ...prev };
      delete next[memoId];
      return next;
    });

    try {
      const response = await apiFetch(`/api/memos/${memoId}/decision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision }),
      });

      const body = (await response.json()) as {
        memo?: DecisionMemoRow;
        auditAction?: string;
        error?: { message?: string };
      };

      if (!response.ok || !body.memo) {
        setErrorByMemoId((prev) => ({
          ...prev,
          [memoId]: body.error?.message ?? `Request failed (HTTP ${response.status}).`,
        }));
        return;
      }

      onMemoUpdated(body.memo, body.auditAction ?? (decision === "APPROVED" ? "memo.approved" : "memo.rejected"));
    } catch {
      setErrorByMemoId((prev) => ({
        ...prev,
        [memoId]: "Network error submitting memo decision.",
      }));
    } finally {
      setSubmittingId(null);
    }
  }

  return (
    <section
      aria-label="HITL Decision Memos"
      className="rounded-lg border border-stone-200 bg-white"
    >
      <div className="flex items-center justify-between border-b border-stone-200 px-4 py-3">
        <div>
          <h2 className="font-mono text-xs font-semibold uppercase tracking-wider text-stone-800">
            Decision Memos (HITL Write Gate)
          </h2>
          <p className="mt-0.5 text-[11px] text-stone-500">
            Agent write proposals enter <code className="text-stone-700">PENDING_APPROVAL</code> and require explicit human sign-off.
          </p>
        </div>
        <span className="font-mono text-[11px] text-stone-500 tabular-nums">
          {memos.length} total
        </span>
      </div>

      {isLoading ? (
        <div className="p-4 text-xs text-stone-500">Loading workspace decision memos…</div>
      ) : memos.length === 0 ? (
        <div className="p-4 text-xs text-stone-500">
          No decision memos in this workspace yet. Switch to{" "}
          <span className="font-medium text-stone-700">Bounded Agent</span> mode and ask Margin to
          draft a decision memo to test the HITL approval flow.
        </div>
      ) : (
        <ul className="divide-y divide-stone-100">
          {memos.map((memo) => {
            const isPending = memo.status === "PENDING_APPROVAL";
            const isBusy = submittingId === memo.id;
            const auditAction = auditConfirmations[memo.id];
            const memoError = errorByMemoId[memo.id];
            const actionItems = Array.isArray(memo.action_items) ? memo.action_items : [];

            return (
              <li key={memo.id} className="p-4 space-y-2.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-stone-950">{memo.title}</h3>
                    <p className="mt-0.5 font-mono text-[10px] text-stone-500">
                      {new Date(memo.created_at).toLocaleString()} · {memo.cited_chunk_ids.length} cited chunk(s)
                      {memo.reviewed_by ? ` · reviewed by ${memo.reviewed_by}` : ""}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <StatusBadge
                      label={memo.access_level}
                      tone={memo.access_level === "private" ? "amber" : "stone"}
                    />
                    <StatusBadge label={memo.status} tone={toneForStatus(memo.status)} />
                  </div>
                </div>

                <p className="text-xs leading-relaxed text-stone-700">{memo.summary}</p>

                {actionItems.length > 0 && (
                  <ul className="list-disc space-y-1 pl-4 text-xs text-stone-700">
                    {actionItems.map((item, idx) => (
                      <li key={`${memo.id}-item-${idx}`}>{item}</li>
                    ))}
                  </ul>
                )}

                {auditAction && (
                  <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 font-mono text-[11px] text-emerald-900">
                    Immutable audit_logs appended: <strong>{auditAction}</strong> (resource_id={memo.id.slice(0, 8)}…)
                  </div>
                )}

                {memoError && (
                  <div
                    role="alert"
                    className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
                  >
                    {memoError}
                  </div>
                )}

                {isPending && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    {!isAdmin ? (
                      <p className="text-[11px] text-amber-800">
                        Admin mode required to Approve or Reject. Switch via the header Access Mode toggle.
                      </p>
                    ) : (
                      <span className="font-mono text-[10px] uppercase tracking-wider text-stone-400">
                        Awaiting human decision
                      </span>
                    )}

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={!isAdmin || isBusy}
                        onClick={() => handleDecision(memo.id, "REJECTED")}
                        className="rounded-md border border-rose-200 bg-white px-3 py-1 text-xs font-medium text-rose-800 transition-colors hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                      >
                        {isBusy ? "Saving…" : "Reject"}
                      </button>
                      <button
                        type="button"
                        disabled={!isAdmin || isBusy}
                        onClick={() => handleDecision(memo.id, "APPROVED")}
                        className="rounded-md bg-emerald-800 px-3 py-1 text-xs font-medium text-white transition-colors hover:bg-emerald-900 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                      >
                        {isBusy ? "Saving…" : "Approve"}
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
