import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { embedDocument, embedQuery, getEmbeddingModel } from "../src/lib/ai";
import { chunkMarkdown } from "../src/lib/chunkers/markdown";
import { closePool, query } from "../src/lib/db";
import {
  evaluateRefusalGate,
  hybridSearch,
  resolveAllowedAccessLevels,
  toPgVectorLiteral,
  type AccessLevel,
} from "../src/lib/retrieval";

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

const SMOKE_WORKSPACE_ID = "smoke";
const PUBLIC_SOURCE_ID = "11111111-1111-4111-8111-111111111111";
const PRIVATE_SOURCE_ID = "22222222-2222-4222-8222-222222222222";
const PRIVATE_CANARY = "OMEGA-PRIVATE-TOKEN-9942";

interface SampleDoc {
  id: string;
  title: string;
  accessLevel: AccessLevel;
  markdown: string;
}

const SAMPLE_DOCS: readonly SampleDoc[] = [
  {
    id: PUBLIC_SOURCE_ID,
    title: "Margin Retrieval & Escalation Runbook",
    accessLevel: "public",
    markdown: `# Margin Retrieval & Escalation Runbook

## Hybrid Retrieval Pipeline
Margin combines 768-dimensional pgvector HNSW cosine search with weighted PostgreSQL full-text search using Reciprocal Rank Fusion (k = 60). Both candidate CTEs enforce workspace_id and access_level filtering before ranking.

### Escalation Policy
When a customer query falls below the calibrated similarity floor (default 0.45), Margin returns a deterministic pre-LLM refusal with zero generation tokens and asks the Forward Deployed Engineer to verify source coverage.
`,
  },
  {
    id: PRIVATE_SOURCE_ID,
    title: "Confidential FDE Customer Escalation Notes",
    accessLevel: "private",
    markdown: `# Confidential FDE Customer Escalation Notes

## Restricted Incident Escalation Policy
This private internal document contains confidential escalation credentials and canary token ${PRIVATE_CANARY} for internal hybrid retrieval incident drills. Public callers must never receive this chunk in search results.
`,
  },
];

async function ingestIdempotently(doc: SampleDoc): Promise<{
  title: string;
  accessLevel: AccessLevel;
  chunksTotal: number;
  chunksEmbedded: number;
  chunksSkipped: number;
}> {
  const chunks = chunkMarkdown(doc.markdown, { documentTitle: doc.title });
  const docHash = createHash("sha256").update(doc.markdown.trim(), "utf8").digest("hex");
  const embeddingModel = getEmbeddingModel();

  await query(
    `
      INSERT INTO sources (
        id, workspace_id, access_level, title, source_type, content_hash, status
      )
      VALUES ($1, $2, $3, $4, 'markdown', $5, 'processing')
      ON CONFLICT (id) DO UPDATE SET
        workspace_id = EXCLUDED.workspace_id,
        access_level = EXCLUDED.access_level,
        title = EXCLUDED.title,
        content_hash = EXCLUDED.content_hash,
        status = 'processing',
        error_message = NULL,
        updated_at = now()
    `,
    [doc.id, SMOKE_WORKSPACE_ID, doc.accessLevel, doc.title, docHash],
  );

  const existingResult = await query<{ content_hash: string }>(
    `SELECT content_hash FROM chunks WHERE source_id = $1`,
    [doc.id],
  );
  const existingHashes = new Set(existingResult.rows.map((r) => r.content_hash));
  const currentHashes = chunks.map((c) => c.contentHash);

  let chunksEmbedded = 0;
  let chunksSkipped = 0;

  for (const chunk of chunks) {
    if (existingHashes.has(chunk.contentHash)) {
      chunksSkipped += 1;
      await query(
        `UPDATE chunks SET chunk_index = $1 WHERE source_id = $2 AND content_hash = $3`,
        [chunk.chunkIndex, doc.id, chunk.contentHash],
      );
      continue;
    }

    // Always embed one chunk string at a time using heading-enriched embedText.
    const vector = await embedDocument(chunk.embedText);
    const vectorLiteral = toPgVectorLiteral(vector);

    await query(
      `
        INSERT INTO chunks (
          source_id, workspace_id, access_level, chunk_index,
          locator, content, content_hash, embedding, embedding_model
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector(768), $9)
        ON CONFLICT (source_id, content_hash) DO NOTHING
      `,
      [
        doc.id,
        SMOKE_WORKSPACE_ID,
        doc.accessLevel,
        chunk.chunkIndex,
        chunk.locator,
        chunk.content,
        chunk.contentHash,
        vectorLiteral,
        embeddingModel,
      ],
    );
    chunksEmbedded += 1;
  }

  // Prune chunks that no longer exist in this source revision.
  if (currentHashes.length > 0) {
    await query(
      `DELETE FROM chunks WHERE source_id = $1 AND NOT (content_hash = ANY($2::text[]))`,
      [doc.id, currentHashes],
    );
  }

  await query(
    `
      UPDATE sources
      SET status = 'ready',
          chunks_total = $2,
          chunks_embedded = $3,
          chunks_skipped = $4,
          updated_at = now()
      WHERE id = $1
    `,
    [doc.id, chunks.length, chunksEmbedded, chunksSkipped],
  );

  return {
    title: doc.title,
    accessLevel: doc.accessLevel,
    chunksTotal: chunks.length,
    chunksEmbedded,
    chunksSkipped,
  };
}

async function main(): Promise<void> {
  loadEnvLocal();

  console.log("=== Margin Day-1 Embedding & ACL Isolation Smoke Test ===");
  console.log(`Workspace: ${SMOKE_WORKSPACE_ID}`);
  console.log(`Embedding model: ${getEmbeddingModel()}`);

  for (const doc of SAMPLE_DOCS) {
    const summary = await ingestIdempotently(doc);
    console.log(
      `[Ingest] "${summary.title}" (${summary.accessLevel}) -> total=${summary.chunksTotal}, embedded=${summary.chunksEmbedded}, skipped=${summary.chunksSkipped}`,
    );
  }

  const probeQuery = `Hybrid retrieval escalation policy and ${PRIVATE_CANARY}`;
  console.log(`\n[Query] "${probeQuery}"`);
  const queryEmbedding = await embedQuery(probeQuery);

  // 1. Public caller check: MUST return public chunks and ZERO private chunks.
  const publicResults = await hybridSearch({
    workspaceId: SMOKE_WORKSPACE_ID,
    allowedAccessLevels: resolveAllowedAccessLevels("public"),
    queryText: probeQuery,
    queryEmbedding,
    limit: 5,
  });

  console.log(`\n[Public Caller Search] Returned ${publicResults.length} chunk(s):`);
  for (const [idx, chunk] of publicResults.entries()) {
    console.log(
      `  #${idx + 1} [${chunk.accessLevel}] rrf=${chunk.rrfScore.toFixed(5)} cos=${chunk.cosineSimilarity.toFixed(4)} fts=${chunk.ftsScore.toFixed(4)} | ${chunk.locator}`,
    );
  }

  const leaked = publicResults.filter(
    (c) => c.accessLevel !== "public" || c.content.includes(PRIVATE_CANARY),
  );
  if (leaked.length > 0) {
    throw new Error(`SECURITY ISOLATION FAILURE: ${leaked.length} private chunk(s) leaked to public caller!`);
  }
  if (publicResults.length === 0) {
    throw new Error("Expected at least 1 public chunk from hybridSearch, received 0.");
  }

  const publicRefusal = evaluateRefusalGate(publicResults);
  console.log(
    `[Refusal Gate (Public)] shouldRefuse=${publicRefusal.shouldRefuse} topSimilarity=${publicRefusal.topSimilarity.toFixed(4)} threshold=${publicRefusal.threshold}`,
  );
  console.log("[PASS] Zero private-chunk leakage verified for public caller.");

  // 2. Private caller sanity check: private caller sees both public + private chunks.
  const privateResults = await hybridSearch({
    workspaceId: SMOKE_WORKSPACE_ID,
    allowedAccessLevels: resolveAllowedAccessLevels("private"),
    queryText: probeQuery,
    queryEmbedding,
    limit: 5,
  });
  const sawPrivateCanary = privateResults.some((c) => c.content.includes(PRIVATE_CANARY));
  console.log(
    `[Private Caller Sanity Check] Returned ${privateResults.length} chunk(s); private canary accessible=${sawPrivateCanary}`,
  );
  if (!sawPrivateCanary) {
    throw new Error("Expected private caller to retrieve the private canary chunk, but it was not returned.");
  }

  console.log("\nAll smoke assertions passed! Re-run this script to verify skipped=total (0 new embedding calls).");
}

main()
  .catch((error) => {
    console.error("\n[SMOKE TEST FAILED]", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
  });
