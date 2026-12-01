import type { GenerateContentResponseUsageMetadata } from "@google/genai";

export interface ModelPricingRate {
  readonly inputUsdPer1M: number;
  readonly outputUsdPer1M: number;
}

export interface CostCalculationInput {
  model: string;
  inputTokens: number;
  outputTokens: number;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/**
 * Per-1M-token USD pricing table for Margin's Gemini models.
 * Used for `query_traces.cost_usd` telemetry and cost-per-1K-query eval reporting.
 */
const MODEL_PRICING_TABLE: Readonly<Record<string, ModelPricingRate>> = {
  "gemini-3.5-flash-lite": { inputUsdPer1M: 0.075, outputUsdPer1M: 0.3 },
  "gemini-3.8-flash": { inputUsdPer1M: 0.3, outputUsdPer1M: 2.5 },
  "gemini-embedding-2": { inputUsdPer1M: 0.15, outputUsdPer1M: 0 },
};

const FALLBACK_PRICING: ModelPricingRate = {
  inputUsdPer1M: 0.3,
  outputUsdPer1M: 2.5,
};

export function getModelPricingRate(model: string): ModelPricingRate {
  const normalized = model.trim().toLowerCase().replace(/^models\//, "");

  if (normalized in MODEL_PRICING_TABLE) {
    return MODEL_PRICING_TABLE[normalized];
  }

  if (normalized.includes("embedding")) {
    return MODEL_PRICING_TABLE["gemini-embedding-2"];
  }

  if (normalized.includes("flash-lite") || normalized.includes("lite")) {
    return MODEL_PRICING_TABLE["gemini-3.5-flash-lite"];
  }

  if (normalized.includes("flash")) {
    return MODEL_PRICING_TABLE["gemini-3.8-flash"];
  }

  return FALLBACK_PRICING;
}

/**
 * Computes USD cost rounded to 8 decimal places (matching `query_traces.cost_usd NUMERIC(12, 8)`).
 */
export function calculateCostUsd(input: CostCalculationInput): number {
  const safeInputTokens =
    Number.isFinite(input.inputTokens) && input.inputTokens > 0 ? input.inputTokens : 0;
  const safeOutputTokens =
    Number.isFinite(input.outputTokens) && input.outputTokens > 0 ? input.outputTokens : 0;

  if (safeInputTokens === 0 && safeOutputTokens === 0) {
    return 0;
  }

  const rate = getModelPricingRate(input.model);
  const rawCost =
    (safeInputTokens / 1_000_000) * rate.inputUsdPer1M +
    (safeOutputTokens / 1_000_000) * rate.outputUsdPer1M;

  return Number(rawCost.toFixed(8));
}

/**
 * Extracts normalized input/output token counts from a Gemini `GenerateContentResponseUsageMetadata`.
 * Includes `toolUsePromptTokenCount` in input tokens and `thoughtsTokenCount` in output tokens
 * so thinking/agentic turns are accounted accurately.
 */
export function extractUsageTokens(usage?: GenerateContentResponseUsageMetadata): TokenUsage {
  if (!usage) {
    return { inputTokens: 0, outputTokens: 0 };
  }

  const promptTokens = usage.promptTokenCount ?? 0;
  const toolUsePromptTokens = usage.toolUsePromptTokenCount ?? 0;
  const candidatesTokens = usage.candidatesTokenCount ?? 0;
  const thoughtsTokens = usage.thoughtsTokenCount ?? 0;

  return {
    inputTokens: Math.max(0, promptTokens + toolUsePromptTokens),
    outputTokens: Math.max(0, candidatesTokens + thoughtsTokens),
  };
}
