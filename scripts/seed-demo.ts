import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { embedDocument, getEmbeddingModel } from "../src/lib/ai";
import { chunkMarkdown } from "../src/lib/chunkers/markdown";
import { chunkYoutube } from "../src/lib/chunkers/youtube";
import { closePool, query, withTransaction } from "../src/lib/db";
import {
  DEMO_CORPUS_DOCUMENTS,
  DEMO_WORKSPACE_ID,
  type DemoSeedDocument,
} from "../src/lib/demo/corpus";
import { ensureEvalCorpusSeeded } from "../src/lib/eval/seed";
import { toPgVectorLiteral } from "../src/lib/retrieval";

function loadEnvLocal(): void {
  const envPath = path.resolve(process.cwd(), ".env.local");
  if (!existsSync(envPath)) return;

  const lines = readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env) || process.env[key] === "") {
      process.env[key] = value;
    }
  }
}

interface NormalizedSeedChunk {
  chunkIndex: number;
  locator: string;
  content: string;
  embedText: string;
  contentHash: string;
  metadata: Record<string, unknown>;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function buildChunksForDemoDoc(doc: DemoSeedDocument): Promise<{
  contentHash: string;
  chunks: NormalizedSeedChunk[];
}> {
  if (doc.sourceType === "youtube") {
    const ytChunks = await chunkYoutube({
      transcript: doc.transcript,
      sourceUrl: doc.sourceUrl,
      documentTitle: doc.title,
    });
    return {
      contentHash: sha256Hex(`${doc.sourceUrl}\n${doc.transcript.trim()}`),
      chunks: ytChunks.map((chunk) => ({
        chunkIndex: chunk.chunkIndex,
        locator: chunk.locator,
        content: chunk.content,
        embedText: chunk.embedText,
        contentHash: chunk.contentHash,
        metadata: { ...chunk.metadata },
      })),
    };
  }

  const mdChunks = chunkMarkdown(doc.markdown, { documentTitle: doc.title });
  return {
    contentHash: sha256Hex(doc.markdown.trim()),
    chunks: mdChunks.map((chunk) => ({
      chunkIndex: chunk.chunkIndex,
      locator: chunk.locator,
      content: chunk.content,
      embedText: chunk.embedText,
      contentHash: chunk.contentHash,
      metadata: {},
    })),
  };
}

async function seedDemoDocument(
  doc: DemoSeedDocument,
  embeddingModel: string,
): Promise<{ chunksTotal: number; chunksEmbedded: number; chunksSkipped: number }> {
  const { contentHash, chunks } = await buildChunksForDemoDoc(doc);
  if (chunks.length === 0) {
    throw new Error(`Demo document "${doc.title}" produced zero chunks.`);
  }

  await query(
    `
      INSERT INTO sources (
        id, workspace_id, access_level, title, source_type, source_url, content_hash, status
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'EMBEDDING')
      ON CONFLICT (id) DO UPDATE SET
        workspace_id = EXCLUDED.workspace_id,
        access_level = EXCLUDED.access_level,
        title = EXCLUDED.title,
        source_type = EXCLUDED.source_type,
        source_url = EXCLUDED.source_url,
        content_hash = EXCLUDED.content_hash,
        updated_at = now()
    `,
    [
      doc.id,
      DEMO_WORKSPACE_ID,
      doc.accessLevel,
      doc.title,
      doc.sourceType,
      doc.sourceUrl,
      contentHash,
    ],
  );

  const existingRes = await query<{ content_hash: string }>(
    `SELECT content_hash FROM chunks WHERE source_id = $1`,
    [doc.id],
  );
  const existingHashes = new Set(existingRes.rows.map((row) => row.content_hash));

  let chunksEmbedded = 0;
  let chunksSkipped = 0;
  const activeHashes: string[] = [];

  for (const chunk of chunks) {
    activeHashes.push(chunk.contentHash);

    if (existingHashes.has(chunk.contentHash)) {
      await query(
        `
          UPDATE chunks
          SET chunk_index = $3,
              workspace_id = $4,
              access_level = $5,
              metadata = $6::jsonb
          WHERE source_id = $1 AND content_hash = $2
        `,
        [
          doc.id,
          chunk.contentHash,
          chunk.chunkIndex,
          DEMO_WORKSPACE_ID,
          doc.accessLevel,
          JSON.stringify(chunk.metadata),
        ],
      );
      chunksSkipped += 1;
      continue;
    }

    // Single-string embedding per AGENTS.md invariant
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
          locator = EXCLUDED.locator,
          content = EXCLUDED.content,
          workspace_id = EXCLUDED.workspace_id,
          access_level = EXCLUDED.access_level,
          metadata = EXCLUDED.metadata,
          embedding = EXCLUDED.embedding,
          embedding_model = EXCLUDED.embedding_model
      `,
      [
        doc.id,
        DEMO_WORKSPACE_ID,
        doc.accessLevel,
        chunk.chunkIndex,
        chunk.locator,
        chunk.content,
        chunk.contentHash,
        JSON.stringify(chunk.metadata),
        vectorLiteral,
        embeddingModel,
      ],
    );
    chunksEmbedded += 1;
  }

  await withTransaction(async (client) => {
    await client.query(
      `
        DELETE FROM chunks
        WHERE source_id = $1
          AND NOT (content_hash = ANY($2::text[]))
      `,
      [doc.id, activeHashes],
    );

    await client.query(`DELETE FROM source_ingestion_payloads WHERE source_id = $1`, [doc.id]);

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
      [doc.id, chunks.length, chunksEmbedded, chunksSkipped],
    );
  });

  return {
    chunksTotal: chunks.length,
    chunksEmbedded,
    chunksSkipped,
  };
}

async function main(): Promise<void> {
  loadEnvLocal();

  const skipEval = process.argv.includes("--skip-eval");
  if (!process.env.DATABASE_URL?.trim()) {
    throw new Error("DATABASE_URL is not set. Configure it in .env.local or your environment.");
  }

  const embeddingModel = getEmbeddingModel();
  console.log(
    `[seed-demo] Seeding '${DEMO_WORKSPACE_ID}' workspace (${DEMO_CORPUS_DOCUMENTS.length} sources, model=${embeddingModel})...`,
  );

  let demoTotal = 0;
  let demoEmbedded = 0;
  let demoSkipped = 0;

  try {
    for (const doc of DEMO_CORPUS_DOCUMENTS) {
      const stats = await seedDemoDocument(doc, embeddingModel);
      demoTotal += stats.chunksTotal;
      demoEmbedded += stats.chunksEmbedded;
      demoSkipped += stats.chunksSkipped;
      console.log(
        `  [${doc.accessLevel.padEnd(7)} | ${doc.sourceType.padEnd(8)}] ${doc.title} -> total=${stats.chunksTotal}, embedded=${stats.chunksEmbedded}, skipped=${stats.chunksSkipped}`,
      );
    }

    console.log(
      `[seed-demo] '${DEMO_WORKSPACE_ID}' workspace complete: total=${demoTotal}, embedded=${demoEmbedded}, skipped=${demoSkipped}.`,
    );

    if (skipEval) {
      console.log("[seed-demo] Skipping 'eval' workspace (--skip-eval).");
    } else {
      console.log("[seed-demo] Seeding 'eval' workspace fixtures and 18 golden eval_cases...");
      const evalSummary = await ensureEvalCorpusSeeded();
      console.log(
        `[seed-demo] '${evalSummary.workspaceId}' workspace complete: docs=${evalSummary.documentsProcessed}, cases=${evalSummary.casesUpserted}, total=${evalSummary.chunksTotal}, embedded=${evalSummary.chunksEmbedded}, skipped=${evalSummary.chunksSkipped}.`,
      );
    }

    console.log("[seed-demo] SUCCESS — Demo corpus seeded idempotently.");
  } finally {
    await closePool();
  }
}

main().catch((error) => {
  console.error("[seed-demo] FAILED:", error instanceof Error ? error.message : error);
  process.exit(1);
});
