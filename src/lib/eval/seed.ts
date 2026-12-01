import { createHash } from "node:crypto";

import { embedDocument, getEmbeddingModel } from "../ai";
import { chunkMarkdown } from "../chunkers/markdown";
import { query, withTransaction } from "../db";
import { toPgVectorLiteral } from "../retrieval";
import {
  EVAL_FIXTURE_CASES,
  EVAL_FIXTURE_DOCUMENTS,
  EVAL_WORKSPACE_ID,
} from "./fixtures";

export interface EvalSeedSummary {
  workspaceId: string;
  documentsProcessed: number;
  chunksTotal: number;
  chunksEmbedded: number;
  chunksSkipped: number;
  casesUpserted: number;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Idempotently seeds the isolated `eval` workspace fixture corpus and 18 golden `eval_cases`.
 * Uses SHA-256 `(source_id, content_hash)` diffing so unchanged chunks require 0 Gemini embedding calls.
 */
export async function ensureEvalCorpusSeeded(): Promise<EvalSeedSummary> {
  const embeddingModel = getEmbeddingModel();
  let chunksTotal = 0;
  let chunksEmbedded = 0;
  let chunksSkipped = 0;

  for (const doc of EVAL_FIXTURE_DOCUMENTS) {
    const chunks = chunkMarkdown(doc.markdown, { documentTitle: doc.title });
    const docHash = sha256Hex(doc.markdown.trim());

    await query(
      `
        INSERT INTO sources (
          id, workspace_id, access_level, title, source_type, source_url, content_hash, status
        )
        VALUES ($1, $2, $3, $4, 'markdown', $5, $6, 'EMBEDDING')
        ON CONFLICT (id) DO UPDATE SET
          workspace_id = EXCLUDED.workspace_id,
          access_level = EXCLUDED.access_level,
          title = EXCLUDED.title,
          source_url = EXCLUDED.source_url,
          content_hash = EXCLUDED.content_hash,
          updated_at = now()
      `,
      [doc.id, EVAL_WORKSPACE_ID, doc.accessLevel, doc.title, doc.sourceUrl, docHash],
    );

    const existingRows = await query<{ content_hash: string }>(
      `SELECT content_hash FROM chunks WHERE source_id = $1`,
      [doc.id],
    );
    const existingHashes = new Set(existingRows.rows.map((row) => row.content_hash));

    let docEmbedded = 0;
    let docSkipped = 0;
    const activeHashes: string[] = [];

    for (const chunk of chunks) {
      activeHashes.push(chunk.contentHash);

      if (existingHashes.has(chunk.contentHash)) {
        await query(
          `
            UPDATE chunks
            SET chunk_index = $3,
                workspace_id = $4,
                access_level = $5
            WHERE source_id = $1 AND content_hash = $2
          `,
          [doc.id, chunk.contentHash, chunk.chunkIndex, EVAL_WORKSPACE_ID, doc.accessLevel],
        );
        docSkipped += 1;
        continue;
      }

      const vector = await embedDocument(chunk.embedText);
      const vectorLiteral = toPgVectorLiteral(vector);

      await query(
        `
          INSERT INTO chunks (
            source_id, workspace_id, access_level, chunk_index,
            locator, content, content_hash, metadata, embedding, embedding_model
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb, $8::vector(768), $9)
          ON CONFLICT (source_id, content_hash) DO UPDATE SET
            chunk_index = EXCLUDED.chunk_index,
            locator = EXCLUDED.locator,
            content = EXCLUDED.content,
            workspace_id = EXCLUDED.workspace_id,
            access_level = EXCLUDED.access_level,
            embedding = EXCLUDED.embedding,
            embedding_model = EXCLUDED.embedding_model
        `,
        [
          doc.id,
          EVAL_WORKSPACE_ID,
          doc.accessLevel,
          chunk.chunkIndex,
          chunk.locator,
          chunk.content,
          chunk.contentHash,
          vectorLiteral,
          embeddingModel,
        ],
      );
      docEmbedded += 1;
    }

    // Prune stale chunks if a fixture document was edited
    await withTransaction(async (client) => {
      await client.query(
        `
          DELETE FROM chunks
          WHERE source_id = $1
            AND NOT (content_hash = ANY($2::text[]))
        `,
        [doc.id, activeHashes],
      );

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
        [doc.id, chunks.length, docEmbedded, docSkipped],
      );
    });

    chunksTotal += chunks.length;
    chunksEmbedded += docEmbedded;
    chunksSkipped += docSkipped;
  }

  for (const evalCase of EVAL_FIXTURE_CASES) {
    await query(
      `
        INSERT INTO eval_cases (
          id, workspace_id, access_level, case_type, question,
          expected_source_id, expected_tool, should_refuse
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (id) DO UPDATE SET
          workspace_id = EXCLUDED.workspace_id,
          access_level = EXCLUDED.access_level,
          case_type = EXCLUDED.case_type,
          question = EXCLUDED.question,
          expected_source_id = EXCLUDED.expected_source_id,
          expected_tool = EXCLUDED.expected_tool,
          should_refuse = EXCLUDED.should_refuse
      `,
      [
        evalCase.id,
        EVAL_WORKSPACE_ID,
        evalCase.accessLevel,
        evalCase.caseType,
        evalCase.question,
        evalCase.expectedSourceId,
        evalCase.expectedTool,
        evalCase.shouldRefuse,
      ],
    );
  }

  return {
    workspaceId: EVAL_WORKSPACE_ID,
    documentsProcessed: EVAL_FIXTURE_DOCUMENTS.length,
    chunksTotal,
    chunksEmbedded,
    chunksSkipped,
    casesUpserted: EVAL_FIXTURE_CASES.length,
  };
}
