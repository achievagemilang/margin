"use client";

export type BadgeTone = "emerald" | "amber" | "rose" | "stone" | "sky";

const TONE_CLASSES: Record<BadgeTone, string> = {
  emerald: "border-emerald-200 bg-emerald-50 text-emerald-900",
  amber: "border-amber-200 bg-amber-50 text-amber-900",
  rose: "border-rose-200 bg-rose-50 text-rose-900",
  stone: "border-stone-200 bg-stone-100 text-stone-700",
  sky: "border-sky-200 bg-sky-50 text-sky-900",
};

export function StatusBadge({
  label,
  tone = "stone",
}: {
  label: string;
  tone?: BadgeTone;
}) {
  return (
    <span
      className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-wide ${TONE_CLASSES[tone]}`}
    >
      {label}
    </span>
  );
}

export function toneForStatus(status: string): BadgeTone {
  switch (status.toUpperCase()) {
    case "INDEXED":
    case "APPROVED":
    case "COMPLETED":
    case "OK":
    case "PASS":
      return "emerald";
    case "PENDING":
    case "PENDING_APPROVAL":
    case "QUEUED":
    case "FETCHING":
    case "CHUNKING":
    case "EMBEDDING":
    case "RUNNING":
      return "amber";
    case "FAILED":
    case "REFUSED":
    case "REJECTED":
    case "BLOCKED":
    case "TIMEOUT":
    case "ERROR":
    case "FAIL":
      return "rose";
    case "PRIVATE":
      return "amber";
    default:
      return "stone";
  }
}
