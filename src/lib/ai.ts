import { GoogleGenAI, ThinkingLevel, type GenerateContentConfig } from "@google/genai";

export const EMBEDDING_DIMENSIONS = 768 as const;

export const DEFAULT_EMBEDDING_MODEL = "gemini-embedding-2";
export const DEFAULT_AGENT_MODEL = "gemini-3.8-flash";
export const DEFAULT_WORKFLOW_MODEL = "gemini-3.5-flash-lite";

export type AgentThinkingLevel = "LOW" | "MEDIUM" | "HIGH";

export function getEmbeddingModel(): string {
  return process.env.GEMINI_EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL;
}

export function getAgentModel(): string {
  return process.env.GEMINI_AGENT_MODEL?.trim() || DEFAULT_AGENT_MODEL;
}

export function getWorkflowModel(): string {
  return process.env.GEMINI_WORKFLOW_MODEL?.trim() || DEFAULT_WORKFLOW_MODEL;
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
  const response = await ai.models.embedContent({
    model,
    contents: trimmed,
    config: {
      taskType,
      outputDimensionality: EMBEDDING_DIMENSIONS,
    },
  });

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
