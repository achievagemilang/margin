import { createHash } from "node:crypto";

import { serve } from "@upstash/workflow/nextjs";

import { embedDocument, getEmbeddingModel } from "@/lib/ai";
import { chunkMarkdown } from "@/lib/chunkers/markdown";
import { chunkPdf, UnprocessablePdfError } from "@/lib/chunkers/pdf";
import { chunkYoutube, YoutubeTranscriptError } from "@/lib/chunkers/youtube";
import { query, withTransaction } from "@/lib/db";
import { toPgVectorLiteral, type AccessLevel } from "@/lib/retrieval";
import {
  getConfiguredWorkflowBaseUrl,
  ingestWorkflowPayloadSchema,
  verifyProductionQstashRequest,
  type IngestWorkflowPayload,
} from "@/lib/workflow";

export const maxDuration = 60;

const EMBED_BATCH_SIZE = 10;
const GITHUB_FETCH_TIMEOUT_MS = 10_000;
const MAX_GITHUB_FILE_BYTES = 4 * 1024 * 1024;

interface NormalizedChunk {
  chunkIndex: number;
  locator: string;
  content: string;
  embedText: string;
  contentHash: string;
  metadata: Record<string, unknown>;
}

interface UnchangedChunkUpdate {
  contentHash: string;
  chunkIndex: number;
  metadata: Record<string, unknown>;
}

type FetchAndChunkResult =
  | { outcome: "missing" }
  | { outcome: "failed"; errorMessage: string }
  | {
      outcome: "ready";
      sourceId: string;
      workspaceId: string;
      accessLevel: AccessLevel;
      chunksTotal: number;
      chunksSkipped: number;
      chunksToEmbed: NormalizedChunk[];
      unchangedChunks: UnchangedChunkUpdate[];
      allHashes: string[];
    };

class TerminalIngestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TerminalIngestError";
  }
}

function encodeSafeGitHubPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\\") || /[\u0000-\u001f]/.test(trimmed)) {
    throw new TerminalIngestError("Invalid GitHub file path.");
  }

  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new TerminalIngestError("GitHub file path contains prohibited traversal segments.");
    }
  }

  return segments.map((seg) => encodeURIComponent(seg)).join("/");
}

async function fetchGitHubRawMarkdown(github: {
  owner: string;
  repo: string;
  path: string;
  sha: string;
}): Promise<string> {
  const apiBase = (process.env.GITHUB_API_BASE_URL?.trim() || "https://api.github.com").replace(
    /\/+$/,
    "",
  );
  const encodedPath = encodeSafeGitHubPath(github.path);
  const url = `${apiBase}/repos/${encodeURIComponent(github.owner)}/${encodeURIComponent(github.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(github.sha)}`;

  const headers: Record<string, string> = {
    Accept: "application/vnd.github.raw+json",
    "User-Agent": "Margin-Second-Brain",
  };
  const token = process.env.GITHUB_TOKEN?.trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
  });

  if (response.status === 404 || response.status === 403 || response.status === 422) {
    throw new TerminalIngestError(
      `GitHub Contents API rejected file fetch (${response.status}) for ${github.owner}/${github.repo}/${github.path}.`,
    );
  }

  if (!response.ok) {
    throw new Error(
      `GitHub Contents API transient error (${response.status}) for ${github.owner}/${github.repo}/${github.path}.`,
    );
  }

  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_GITHUB_FILE_BYTES) {
    throw new TerminalIngestError(
      `GitHub Markdown file ${github.path} exceeds the 4 MB size limit.`,
    );
  }

  return text;
}

async function markSourceFailedAndCleanup(sourceId: string, errorMessage: string): Promise<void> {
  const safeMessage = errorMessage.slice(0, 1000);
  await withTransaction(async (client) => {
    await client.query(
      `
        UPDATE sources
        SET status = 'FAILED',
            error_message = $2,
            updated_at = now()
        WHERE id = $1
      `,
      [sourceId, safeMessage],
    );
    await client.query(`DELETE FROM source_ingestion_payloads WHERE source_id = $1`, [sourceId]);
  });
}

const configuredWorkflowBaseUrl = getConfiguredWorkflowBaseUrl();

const { POST: workflowPost } = serve<IngestWorkflowPayload>(
  async (context) => {
    const parsedPayload = ingestWorkflowPayloadSchema.safeParse(context.requestPayload);
    if (!parsedPayload.success) {
      return { status: "INVALID_PAYLOAD" };
    }

    const payload = parsedPayload.data;

    // Step 1: Fetch raw payload (from Claim-Check staging or GitHub/YouTube),
    // chunk deterministically, and diff against existing content_hash rows.
    const prepared = await context.run<FetchAndChunkResult>("fetch-and-chunk", async () => {
      const sourceResult = await query<{
        id: string;
        workspace_id: string;
        access_level: AccessLevel;
        title: string;
        source_type: "markdown" | "pdf" | "youtube" | "github";
        source_url: string | null;
      }>(
        `
          SELECT id, workspace_id, access_level, title, source_type, source_url
          FROM sources
          WHERE id = $1 AND workspace_id = $2
        `,
        [payload.sourceId, payload.workspaceId],
      );

      const source = sourceResult.rows[0];
      if (!source) {
        return { outcome: "missing" };
      }

      try {
        await query(
          `UPDATE sources SET status = 'FETCHING', error_message = NULL, updated_at = now() WHERE id = $1`,
          [source.id],
        );

        let rawText: string | null = null;
        let rawBytes: Buffer | null = null;

        if (source.source_type === "github") {
          if (!payload.github) {
            throw new TerminalIngestError("Missing GitHub commit reference for github source.");
          }
          rawText = await fetchGitHubRawMarkdown(payload.github);
          const contentHash = createHash("sha256").update(rawText.trim(), "utf8").digest("hex");
          await query(
            `UPDATE sources SET content_hash = $2, updated_at = now() WHERE id = $1`,
            [source.id, contentHash],
          );
        } else {
          const staged = await query<{
            raw_text: string | null;
            raw_bytes: Buffer | null;
          }>(
            `SELECT raw_text, raw_bytes FROM source_ingestion_payloads WHERE source_id = $1`,
            [source.id],
          );

          rawText = staged.rows[0]?.raw_text ?? null;
          rawBytes = staged.rows[0]?.raw_bytes ?? null;
        }

        await query(
          `UPDATE sources SET status = 'CHUNKING', updated_at = now() WHERE id = $1`,
          [source.id],
        );

        let chunks: NormalizedChunk[] = [];

        if (source.source_type === "markdown" || source.source_type === "github") {
          if (!rawText || !rawText.trim()) {
            throw new TerminalIngestError("Markdown content is empty.");
          }
          chunks = chunkMarkdown(rawText, { documentTitle: source.title }).map((c) => ({
            chunkIndex: c.chunkIndex,
            locator: c.locator,
            content: c.content,
            embedText: c.embedText,
            contentHash: c.contentHash,
            metadata: {},
          }));
        } else if (source.source_type === "pdf") {
          if (!rawBytes || rawBytes.byteLength === 0) {
            throw new UnprocessablePdfError("Staged PDF payload is missing or empty.");
          }
          const pdfChunks = await chunkPdf(new Uint8Array(rawBytes), {
            documentTitle: source.title,
          });
          chunks = pdfChunks.map((c) => ({
            chunkIndex: c.chunkIndex,
            locator: c.locator,
            content: c.content,
            embedText: c.embedText,
            contentHash: c.contentHash,
            metadata: { ...c.metadata },
          }));
        } else if (source.source_type === "youtube") {
          const ytChunks = await chunkYoutube({
            transcript: rawText ?? undefined,
            sourceUrl: source.source_url ?? undefined,
            documentTitle: source.title,
          });
          chunks = ytChunks.map((c) => ({
            chunkIndex: c.chunkIndex,
            locator: c.locator,
            content: c.content,
            embedText: c.embedText,
            contentHash: c.contentHash,
            metadata: { ...c.metadata },
          }));
        }

        if (chunks.length === 0) {
          throw new TerminalIngestError("Source produced zero indexable text chunks.");
        }

        const existingResult = await query<{ content_hash: string }>(
          `SELECT content_hash FROM chunks WHERE source_id = $1`,
          [source.id],
        );
        const existingHashes = new Set(existingResult.rows.map((r) => r.content_hash));

        const chunksToEmbed: NormalizedChunk[] = [];
        const unchangedChunks: UnchangedChunkUpdate[] = [];
        const allHashes: string[] = [];

        for (const chunk of chunks) {
          allHashes.push(chunk.contentHash);
          if (existingHashes.has(chunk.contentHash)) {
            unchangedChunks.push({
              contentHash: chunk.contentHash,
              chunkIndex: chunk.chunkIndex,
              metadata: chunk.metadata,
            });
          } else {
            chunksToEmbed.push(chunk);
          }
        }

        await query(
          `
            UPDATE sources
            SET status = 'EMBEDDING',
                chunks_total = $2,
                chunks_skipped = $3,
                updated_at = now()
            WHERE id = $1
          `,
          [source.id, chunks.length, unchangedChunks.length],
        );

        return {
          outcome: "ready",
          sourceId: source.id,
          workspaceId: source.workspace_id,
          accessLevel: source.access_level,
          chunksTotal: chunks.length,
          chunksSkipped: unchangedChunks.length,
          chunksToEmbed,
          unchangedChunks,
          allHashes,
        };
      } catch (error) {
        if (
          error instanceof UnprocessablePdfError ||
          error instanceof YoutubeTranscriptError ||
          error instanceof TerminalIngestError
        ) {
          return {
            outcome: "failed",
            errorMessage: error.message,
          };
        }
        throw error;
      }
    });

    if (prepared.outcome === "missing") {
      return { status: "MISSING" };
    }

    if (prepared.outcome === "failed") {
      await context.run("mark-failed", async () => {
        await markSourceFailedAndCleanup(payload.sourceId, prepared.errorMessage);
      });
      return { status: "FAILED", error: prepared.errorMessage };
    }

    // Step 2..N: Embed only new/modified chunks in checkpointed batches of <= 10 chunks.
    // Inside each batch, embed one string at a time per AGENTS.md invariant.
    const batchCount = Math.ceil(prepared.chunksToEmbed.length / EMBED_BATCH_SIZE);
    for (let batchIndex = 0; batchIndex < batchCount; batchIndex += 1) {
      const start = batchIndex * EMBED_BATCH_SIZE;
      const batch = prepared.chunksToEmbed.slice(start, start + EMBED_BATCH_SIZE);

      await context.run(`embed-batch-${batchIndex}`, async () => {
        const embeddingModel = getEmbeddingModel();

        for (const chunk of batch) {
          const vector = await embedDocument(chunk.embedText);
          const vectorLiteral = toPgVectorLiteral(vector);

          await query(
            `
              INSERT INTO chunks (
                source_id, workspace_id, access_level, chunk_index,
                locator, content, content_hash, metadata, embedding, embedding_model
              )
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::vector(768), $10)
              ON CONFLICT (source_id, content_hash) DO UPDATE SET
                chunk_index = EXCLUDED.chunk_index,
                access_level = EXCLUDED.access_level,
                metadata = EXCLUDED.metadata
            `,
            [
              prepared.sourceId,
              prepared.workspaceId,
              prepared.accessLevel,
              chunk.chunkIndex,
              chunk.locator,
              chunk.content,
              chunk.contentHash,
              JSON.stringify(chunk.metadata),
              vectorLiteral,
              embeddingModel,
            ],
          );
        }

        return { batchIndex, embedded: batch.length };
      });
    }

    // Final Step: Transactionally update unchanged chunk indices, prune obsolete chunks,
    // mark source INDEXED, and remove temporary staged payload.
    await context.run("finalize-source", async () => {
      await withTransaction(async (client) => {
        for (const unchanged of prepared.unchangedChunks) {
          await client.query(
            `
              UPDATE chunks
              SET chunk_index = $1,
                  access_level = $2,
                  metadata = $3::jsonb
              WHERE source_id = $4 AND content_hash = $5
            `,
            [
              unchanged.chunkIndex,
              prepared.accessLevel,
              JSON.stringify(unchanged.metadata),
              prepared.sourceId,
              unchanged.contentHash,
            ],
          );
        }

        if (prepared.allHashes.length > 0) {
          await client.query(
            `
              DELETE FROM chunks
              WHERE source_id = $1
                AND NOT (content_hash = ANY($2::text[]))
            `,
            [prepared.sourceId, prepared.allHashes],
          );
        } else {
          await client.query(`DELETE FROM chunks WHERE source_id = $1`, [prepared.sourceId]);
        }

        await client.query(
          `
            UPDATE sources
            SET status = 'INDEXED',
                chunks_total = $2,
                chunks_embedded = $3,
                chunks_skipped = $4,
                error_message = NULL,
                updated_at = now()
            WHERE id = $1
          `,
          [
            prepared.sourceId,
            prepared.chunksTotal,
            prepared.chunksToEmbed.length,
            prepared.chunksSkipped,
          ],
        );

        await client.query(`DELETE FROM source_ingestion_payloads WHERE source_id = $1`, [
          prepared.sourceId,
        ]);
      });
    });

    return {
      status: "INDEXED",
      sourceId: prepared.sourceId,
      chunksTotal: prepared.chunksTotal,
      chunksEmbedded: prepared.chunksToEmbed.length,
      chunksSkipped: prepared.chunksSkipped,
    };
  },
  {
    ...(configuredWorkflowBaseUrl ? { baseUrl: configuredWorkflowBaseUrl } : {}),
    async failureFunction({ context, failStatus, failResponse }) {
      const parsed = ingestWorkflowPayloadSchema.safeParse(context.requestPayload);
      if (parsed.success) {
        const message =
          typeof failResponse === "string" && failResponse.trim()
            ? failResponse.trim()
            : `Ingestion workflow failed with status ${failStatus}.`;
        await markSourceFailedAndCleanup(parsed.data.sourceId, message);
      }
    },
  },
);

export async function POST(request: Request): Promise<Response> {
  const verificationError = await verifyProductionQstashRequest(request);
  if (verificationError) {
    return verificationError;
  }
  return workflowPost(request);
}
