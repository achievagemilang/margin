import { z } from "zod";

import type { ExecutionMode } from "../ask/sse";
import type { RetrievalMode } from "../retrieval";

export const evalCellInputSchema = z.object({
  executionMode: z.enum(["workflow", "agent"]),
  retrievalMode: z.enum(["hybrid", "vector", "fts"]),
});

export const runEvalBodySchema = z.object({
  executionMode: z.enum(["workflow", "agent"]).optional(),
  retrievalMode: z.enum(["hybrid", "vector", "fts"]).optional(),
  cells: z.array(evalCellInputSchema).min(1).max(6).optional(),
  label: z.string().trim().min(1).max(80).default("ui-run"),
  concurrency: z.coerce.number().int().min(1).max(2).default(2),
});

export interface NormalizedEvalCell {
  executionMode: ExecutionMode;
  retrievalMode: RetrievalMode;
}

export interface NormalizedRunEvalRequest {
  cells: NormalizedEvalCell[];
  label: string;
  concurrency: number;
}

/**
 * Validates and normalizes `POST /api/eval/run` payloads.
 * Supports both multi-cell `{ cells: [...] }` (UI) and single-cell
 * `{ executionMode, retrievalMode }` (backwards-compatible curl/CLI) payloads,
 * deduplicating cells while preserving selection order.
 */
export function normalizeRunEvalRequest(rawJson: unknown): NormalizedRunEvalRequest {
  const parsed = runEvalBodySchema.parse(rawJson);

  const rawCells: NormalizedEvalCell[] =
    parsed.cells && parsed.cells.length > 0
      ? parsed.cells
      : [
          {
            executionMode: parsed.executionMode ?? "workflow",
            retrievalMode: parsed.retrievalMode ?? "hybrid",
          },
        ];

  const deduped: NormalizedEvalCell[] = [];
  const seen = new Set<string>();
  for (const cell of rawCells) {
    const key = `${cell.executionMode}:${cell.retrievalMode}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(cell);
    }
  }

  return {
    cells: deduped,
    label: parsed.label,
    concurrency: parsed.concurrency,
  };
}
