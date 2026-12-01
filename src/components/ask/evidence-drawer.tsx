"use client";

import type { RenderedCitation } from "@/lib/citations";

import { StatusBadge, toneForStatus } from "../ui/status-badge";

export interface EvidenceDrawerProps {
  citations: readonly RenderedCitation[];
  activeIndex: number | null;
  onSelectIndex: (index: number) => void;
  onClose: () => void;
}

function buildDeepLink(citation: RenderedCitation): { href: string; label: string } | null {
  if (!citation.sourceUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(citation.sourceUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  if (citation.sourceType === "youtube") {
    const startSec =
      typeof citation.metadata.startSeconds === "number"
        ? Math.max(0, Math.floor(citation.metadata.startSeconds))
        : null;
    if (startSec !== null) {
      parsed.searchParams.set("t", `${startSec}s`);
      return {
        href: parsed.toString(),
        label: `Open YouTube at ${startSec}s`,
      };
    }
    return { href: parsed.toString(), label: "Open YouTube source" };
  }

  if (citation.sourceType === "github") {
    return { href: parsed.toString(), label: "Open GitHub source" };
  }

  return { href: parsed.toString(), label: "Open original source" };
}

export function EvidenceDrawer({
  citations,
  activeIndex,
  onSelectIndex,
  onClose,
}: EvidenceDrawerProps) {
  const selected =
    citations.find((c) => c.index === activeIndex) ?? (citations.length > 0 ? citations[0] : null);

  if (!selected) {
    return (
      <aside className="rounded-lg border border-stone-200 bg-white p-5">
        <div className="flex items-center justify-between border-b border-stone-100 pb-3">
          <h2 className="font-mono text-xs font-semibold uppercase tracking-wider text-stone-700">
            Evidence Drawer
          </h2>
        </div>
        <p className="mt-4 text-xs leading-relaxed text-stone-500">
          Click any inline citation chip such as{" "}
          <span className="rounded border border-emerald-200 bg-emerald-50 px-1 font-mono text-[11px] text-emerald-900">
            [1]
          </span>{" "}
          to inspect the verbatim chunk text, heading locator, cosine similarity, ACL badge, and
          deep link.
        </p>
      </aside>
    );
  }

  const deepLink = buildDeepLink(selected);
  const pdfPage =
    typeof selected.metadata.page === "number" ? selected.metadata.page : null;
  const startSeconds =
    typeof selected.metadata.startSeconds === "number" ? selected.metadata.startSeconds : null;

  return (
    <aside
      aria-label="Evidence Drawer"
      className="rounded-lg border border-stone-200 bg-white shadow-xs"
    >
      <div className="flex items-center justify-between border-b border-stone-200 px-4 py-3">
        <div className="flex items-center gap-2">
          <span className="inline-flex h-5 items-center rounded bg-stone-900 px-1.5 font-mono text-[11px] font-medium text-white">
            [{selected.index}]
          </span>
          <h2 className="font-mono text-xs font-semibold uppercase tracking-wider text-stone-800">
            Evidence Drawer
          </h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded px-2 py-0.5 font-mono text-[11px] text-stone-500 hover:bg-stone-100 hover:text-stone-900 cursor-pointer"
        >
          Close
        </button>
      </div>

      {/* Quick citation switcher when multiple citations exist */}
      {citations.length > 1 && (
        <div className="flex flex-wrap gap-1.5 border-b border-stone-100 bg-[#FAF9F6] px-4 py-2">
          {citations.map((c) => (
            <button
              key={c.chunkId}
              type="button"
              onClick={() => onSelectIndex(c.index)}
              className={`rounded border px-2 py-0.5 font-mono text-[11px] transition-colors cursor-pointer ${
                c.index === selected.index
                  ? "border-stone-900 bg-stone-900 text-white"
                  : "border-stone-200 bg-white text-stone-700 hover:border-stone-400"
              }`}
            >
              [{c.index}]
            </button>
          ))}
        </div>
      )}

      <div className="space-y-4 p-4">
        {/* Source Header & Badges */}
        <div>
          <p className="text-sm font-semibold text-stone-950">{selected.sourceTitle}</p>
          <p className="mt-1 font-mono text-[11px] leading-relaxed text-stone-600">
            {selected.locator}
          </p>
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <StatusBadge
              label={selected.accessLevel}
              tone={selected.accessLevel === "private" ? "amber" : "emerald"}
            />
            <StatusBadge label={selected.sourceType} tone="stone" />
            <StatusBadge label={`chunk #${selected.chunkIndex}`} tone="stone" />
            {pdfPage !== null && <StatusBadge label={`page ${pdfPage}`} tone="sky" />}
            {startSeconds !== null && <StatusBadge label={`t=${startSeconds}s`} tone="sky" />}
          </div>
        </div>

        {/* Retrieval Scores */}
        <div className="grid grid-cols-3 gap-2 rounded-md border border-stone-200 bg-[#FAF9F6] p-2.5">
          <div>
            <p className="font-mono text-[10px] uppercase tracking-wider text-stone-500">Cosine</p>
            <p className="mt-0.5 font-mono text-xs font-semibold text-stone-900 tabular-nums">
              {selected.cosineSimilarity.toFixed(4)}
            </p>
          </div>
          <div>
            <p className="font-mono text-[10px] uppercase tracking-wider text-stone-500">FTS</p>
            <p className="mt-0.5 font-mono text-xs font-semibold text-stone-900 tabular-nums">
              {selected.ftsScore.toFixed(4)}
            </p>
          </div>
          <div>
            <p className="font-mono text-[10px] uppercase tracking-wider text-stone-500">RRF</p>
            <p className="mt-0.5 font-mono text-xs font-semibold text-stone-900 tabular-nums">
              {selected.rrfScore.toFixed(4)}
            </p>
          </div>
        </div>

        {/* Deep Link */}
        {deepLink && (
          <a
            href={deepLink.href}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-between rounded-md border border-stone-200 bg-stone-50 px-3 py-2 text-xs font-medium text-stone-800 transition-colors hover:border-stone-400 hover:bg-stone-100"
          >
            <span>{deepLink.label}</span>
            <span className="font-mono text-[11px] text-stone-500">↗</span>
          </a>
        )}

        {/* Raw Chunk Content */}
        <div>
          <div className="flex items-center justify-between">
            <p className="font-mono text-[10px] uppercase tracking-wider text-stone-500">
              Verbatim Chunk Text
            </p>
            <StatusBadge
              label={selected.accessLevel === "private" ? "ACL Private" : "ACL Public"}
              tone={toneForStatus(selected.accessLevel)}
            />
          </div>
          <div className="mt-2 max-h-80 overflow-y-auto rounded-md border border-stone-200 bg-[#FAF9F6] p-3 text-xs leading-relaxed text-stone-800 whitespace-pre-wrap">
            {selected.content}
          </div>
          <p className="mt-2 font-mono text-[10px] text-stone-400 truncate">
            chunk_id: {selected.chunkId}
          </p>
        </div>
      </div>
    </aside>
  );
}
