import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http, { type Server } from "node:http";
import net from "node:net";
import path from "node:path";

import { startDevServer } from "@upstash/qstash";

import { buildYoutubeDeepLink } from "../src/lib/chunkers/youtube";
import { closePool, query } from "../src/lib/db";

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

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Could not allocate ephemeral port.")));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function escapePdfString(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/**
 * Generates a minimal, spec-valid PDF 1.4 binary with one page per string in `pages`.
 * Passing `[""]` creates a valid blank PDF with zero extractable text (scanned/empty case).
 */
function buildMinimalPdf(pages: readonly string[]): Buffer {
  const objects: string[] = [];
  const pageCount = pages.length;

  // Object 1: Catalog
  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

  // Object 2: Pages tree (page objects start at 4, pairs of [Page, Content])
  const kidRefs = pages.map((_, idx) => `${4 + idx * 2} 0 R`).join(" ");
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [ ${kidRefs} ] /Count ${pageCount} >>\nendobj\n`);

  // Object 3: Built-in Helvetica Type1 Font
  objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");

  // Objects 4..: Page + Content stream pairs
  for (let i = 0; i < pageCount; i += 1) {
    const pageObjNum = 4 + i * 2;
    const contentObjNum = pageObjNum + 1;
    const pageText = pages[i];

    objects.push(
      `${pageObjNum} 0 obj\n` +
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
        `/Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjNum} 0 R >>\n` +
        `endobj\n`,
    );

    const stream = pageText.trim()
      ? `BT\n/F1 12 Tf\n72 720 Td\n(${escapePdfString(pageText)}) Tj\nET\n`
      : "";
    const streamLen = Buffer.byteLength(stream, "utf8");
    objects.push(
      `${contentObjNum} 0 obj\n<< /Length ${streamLen} >>\nstream\n${stream}endstream\nendobj\n`,
    );
  }

  const header = "%PDF-1.4\n";
  const parts: string[] = [header];
  const offsets: number[] = [0]; // Object 0 is the free head
  let currentOffset = Buffer.byteLength(header, "utf8");

  for (const obj of objects) {
    offsets.push(currentOffset);
    parts.push(obj);
    currentOffset += Buffer.byteLength(obj, "utf8");
  }

  const xrefOffset = currentOffset;
  const totalObjs = objects.length + 1;
  let xref = `xref\n0 ${totalObjs}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  const trailer =
    `trailer\n<< /Size ${totalObjs} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  parts.push(xref, trailer);
  return Buffer.from(parts.join(""), "utf8");
}

function signGitHubBody(rawBody: string, secret: string): string {
  const hex = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return `sha256=${hex}`;
}

interface SourceResponse {
  source: {
    id: string;
    workspace_id: string;
    access_level: "public" | "private";
    title: string;
    source_type: string;
    source_url: string | null;
    status: "PENDING" | "FETCHING" | "CHUNKING" | "EMBEDDING" | "INDEXED" | "FAILED";
    chunks_total: number;
    chunks_embedded: number;
    chunks_skipped: number;
    error_message: string | null;
  };
  chunks?: Array<{
    id: string;
    chunk_index: number;
    locator: string;
    content: string;
    content_hash: string;
    metadata: Record<string, unknown>;
  }>;
}

async function pollSourceUntilTerminal(
  baseUrl: string,
  sourceId: string,
  headers: Record<string, string>,
  timeoutMs = 60_000,
): Promise<SourceResponse> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = "UNKNOWN";

  while (Date.now() < deadline) {
    const resp = await fetch(`${baseUrl}/api/sources/${sourceId}?include_chunks=true`, {
      headers,
    });
    if (!resp.ok) {
      throw new Error(`Polling GET /api/sources/${sourceId} failed with HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as SourceResponse;
    lastStatus = data.source.status;
    if (lastStatus === "INDEXED" || lastStatus === "FAILED") {
      return data;
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for source ${sourceId} to reach INDEXED/FAILED (last status=${lastStatus}).`,
  );
}

async function waitForServerReady(baseUrl: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${baseUrl}/api/sources`);
      if (resp.ok) return;
    } catch {
      // Server not listening yet
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for Next.js server at ${baseUrl} to become ready.`);
}

async function startMockGitHubServer(files: Map<string, string>): Promise<{
  server: Server;
  baseUrl: string;
}> {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = reqUrl.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/);
    if (!match) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Not Found" }));
      return;
    }

    const [, owner, repo, rawPath] = match;
    const decodedPath = rawPath
      .split("/")
      .map((s) => decodeURIComponent(s))
      .join("/");
    const key = `${owner}/${repo}/${decodedPath}`;
    const content = files.get(key);

    if (content === undefined) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "File Not Found" }));
      return;
    }

    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(content);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  assert(addr && typeof addr !== "string", "Failed to bind mock GitHub server.");
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function stopChildProcess(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;

  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
      resolve();
    }, 3_000);

    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });

    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function main(): Promise<void> {
  loadEnvLocal();

  const TEST_WORKSPACE = "test-ingest";
  const adminToken = process.env.MARGIN_ADMIN_TOKEN?.trim() || `test-admin-${randomUUID()}`;
  const webhookSecret = process.env.GITHUB_WEBHOOK_SECRET?.trim() || `test-gh-secret-${randomUUID()}`;
  const testDeliveryIds: string[] = [];

  const mockGitHubFiles = new Map<string, string>([
    [
      "acme/margin-docs/docs/runbook.md",
      `# FDE GitHub Sync Runbook

## Webhook Verification
GitHub webhooks are verified using HMAC-SHA256 over the raw request body with crypto.timingSafeEqual.

## Idempotent Deduplication
Delivery IDs from x-github-delivery are atomically recorded in webhook_deliveries before spawning ingestion workflows.
`,
    ],
  ]);

  let mockServer: Server | null = null;
  let nextChild: ChildProcess | null = null;
  let nextLogs = "";

  const cleanup = async () => {
    // Append-only audit_logs safety: NEVER delete from audit_logs!
    try {
      await query(`DELETE FROM sources WHERE workspace_id = $1`, [TEST_WORKSPACE]);
      if (testDeliveryIds.length > 0) {
        await query(`DELETE FROM webhook_deliveries WHERE delivery_id = ANY($1::text[])`, [
          testDeliveryIds,
        ]);
      }
    } catch (err) {
      console.error("[Cleanup warning]", err);
    }

    if (mockServer) {
      await new Promise<void>((resolve) => mockServer!.close(() => resolve()));
      mockServer = null;
    }

    await stopChildProcess(nextChild);
    nextChild = null;
    await closePool();
  };

  const onSignal = (sig: NodeJS.Signals) => {
    console.error(`\nReceived ${sig}, cleaning up...`);
    void cleanup().finally(() => process.exit(1));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    console.log("=== Margin Day-2 End-to-End Ingestion & Webhook Verification ===");

    const mock = await startMockGitHubServer(mockGitHubFiles);
    mockServer = mock.server;
    console.log(`[Setup] Mock GitHub Contents API running at ${mock.baseUrl}`);

    let baseUrl = process.env.MARGIN_BASE_URL?.trim().replace(/\/+$/, "") ?? "";
    if (!baseUrl) {
      // Ensure the local QStash dev server is running before spawning `next start`
      // (since `next start` sets NODE_ENV=production where @upstash/qstash skips auto-start).
      process.env.QSTASH_DEV = "true";
      console.log("[Setup] Starting local QStash dev server (QSTASH_DEV=true)...");
      await startDevServer();

      const port = await getFreePort();
      baseUrl = `http://127.0.0.1:${port}`;
      const hasBuild = existsSync(path.resolve(process.cwd(), ".next/BUILD_ID"));
      const nextCmd = hasBuild ? "start" : "dev";
      const nextBin = path.resolve(process.cwd(), "node_modules/.bin/next");

      console.log(`[Setup] Spawning Next.js (${nextCmd}) at ${baseUrl} with QSTASH_DEV=true...`);
      nextChild = spawn(nextBin, [nextCmd, "-p", String(port), "-H", "127.0.0.1"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          QSTASH_DEV: "true",
          UPSTASH_WORKFLOW_URL: baseUrl,
          GITHUB_API_BASE_URL: mock.baseUrl,
          GITHUB_WEBHOOK_WORKSPACE_ID: TEST_WORKSPACE,
          GITHUB_WEBHOOK_SECRET: webhookSecret,
          MARGIN_ADMIN_TOKEN: adminToken,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      nextChild.stdout?.on("data", (d: Buffer) => {
        nextLogs += d.toString("utf8");
      });
      nextChild.stderr?.on("data", (d: Buffer) => {
        nextLogs += d.toString("utf8");
      });

      await waitForServerReady(baseUrl);
      console.log("[Setup] Next.js server is ready.");
    } else {
      console.log(`[Setup] Using existing Next.js server at ${baseUrl}`);
    }

    const adminHeaders: Record<string, string> = {
      Authorization: `Bearer ${adminToken}`,
      "x-margin-workspace": TEST_WORKSPACE,
    };

    // -------------------------------------------------------------------------
    // 1. Markdown Initial Upload -> INDEXED, then 1-paragraph edit + pruning
    // -------------------------------------------------------------------------
    console.log("\n[Test 1] Markdown upload + SHA-256 diff re-upload + obsolete chunk pruning");

    const mdTitle = "Day 2 Diff Runbook";
    const mdInitial = `# Day 2 Diff Runbook

## Section One Stable
Margin enforces strict SQL-level workspace and access_level isolation before ranking vector or full-text candidates.

## Section Two Editable
Initial paragraph describing the pre-edit ingestion batch size and retry behavior.

## Section Three Removed Later
This entire section will be deleted in revision two so we can verify transactional obsolete-chunk pruning.
`;

    const mdCreateResp = await fetch(`${baseUrl}/api/sources`, {
      method: "POST",
      headers: { ...adminHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        title: mdTitle,
        source_type: "markdown",
        access_level: "public",
        content: mdInitial,
      }),
    });
    assert(mdCreateResp.status === 202, `Expected 202 for Markdown upload, got ${mdCreateResp.status}`);
    const mdCreated = (await mdCreateResp.json()) as { source: { id: string }; workflowRunId: string };
    assert(Boolean(mdCreated.workflowRunId), "Expected workflowRunId in 202 response.");

    const mdRev1 = await pollSourceUntilTerminal(baseUrl, mdCreated.source.id, adminHeaders);
    assert(mdRev1.source.status === "INDEXED", `Expected INDEXED, got ${mdRev1.source.status}: ${mdRev1.source.error_message}`);
    assert(mdRev1.source.chunks_total === 3, `Expected 3 chunks on rev 1, got ${mdRev1.source.chunks_total}`);
    assert(mdRev1.source.chunks_embedded === 3, `Expected 3 embedded on rev 1, got ${mdRev1.source.chunks_embedded}`);
    assert(mdRev1.source.chunks_skipped === 0, `Expected 0 skipped on rev 1, got ${mdRev1.source.chunks_skipped}`);

    // Re-upload edited version (by title + source_type, without passing source_id)
    const mdEdited = `# Day 2 Diff Runbook

## Section One Stable
Margin enforces strict SQL-level workspace and access_level isolation before ranking vector or full-text candidates.

## Section Two Editable
Updated paragraph after editing Section Two while leaving Section One byte-for-byte identical.
`;

    const mdReuploadResp = await fetch(`${baseUrl}/api/sources`, {
      method: "POST",
      headers: { ...adminHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        title: mdTitle,
        source_type: "markdown",
        access_level: "public",
        content: mdEdited,
      }),
    });
    assert(mdReuploadResp.status === 202, `Expected 202 on re-upload, got ${mdReuploadResp.status}`);
    const mdReuploaded = (await mdReuploadResp.json()) as { source: { id: string } };
    assert(
      mdReuploaded.source.id === mdCreated.source.id,
      "Re-upload by (workspace_id, title, source_type) must reuse the existing source_id.",
    );

    const mdRev2 = await pollSourceUntilTerminal(baseUrl, mdCreated.source.id, adminHeaders);
    assert(mdRev2.source.status === "INDEXED", `Expected INDEXED on rev 2, got ${mdRev2.source.status}`);
    assert(mdRev2.source.chunks_total === 2, `Expected 2 chunks on rev 2, got ${mdRev2.source.chunks_total}`);
    assert(mdRev2.source.chunks_skipped === 1, `Expected chunks_skipped === 1, got ${mdRev2.source.chunks_skipped}`);
    assert(mdRev2.source.chunks_embedded === 1, `Expected chunks_embedded === 1, got ${mdRev2.source.chunks_embedded}`);
    assert(
      mdRev2.chunks?.length === 2 &&
        !mdRev2.chunks.some((c) => c.locator.includes("Section Three")),
      "Obsolete Section Three chunk must be pruned from chunks table.",
    );
    console.log(
      `  [PASS] Markdown rev1 (3 embedded) -> rev2 (total=2, skipped=1, embedded=1, Section Three pruned).`,
    );

    // -------------------------------------------------------------------------
    // 2. PDF Extraction + Scanned/Empty PDF FAILED Handling
    // -------------------------------------------------------------------------
    console.log("\n[Test 2] PDF extraction (valid multi-page) + empty/scanned PDF FAILED handling");

    const validPdfBytes = buildMinimalPdf([
      "Margin Page One: Hybrid retrieval fuses pgvector HNSW cosine similarity with PostgreSQL full-text search.",
      "Margin Page Two: Checkpointed Upstash workflows embed at most ten chunks per step with Claim-Check staging.",
    ]);
    const validPdfForm = new FormData();
    validPdfForm.append("title", "Architecture Overview PDF");
    validPdfForm.append("source_type", "pdf");
    validPdfForm.append("access_level", "public");
    validPdfForm.append(
      "file",
      new Blob([new Uint8Array(validPdfBytes)], { type: "application/pdf" }),
      "architecture.pdf",
    );

    const pdfUploadResp = await fetch(`${baseUrl}/api/sources`, {
      method: "POST",
      headers: adminHeaders,
      body: validPdfForm,
    });
    assert(pdfUploadResp.status === 202, `Expected 202 for PDF upload, got ${pdfUploadResp.status}`);
    const pdfCreated = (await pdfUploadResp.json()) as { source: { id: string } };

    const pdfResult = await pollSourceUntilTerminal(baseUrl, pdfCreated.source.id, adminHeaders);
    assert(pdfResult.source.status === "INDEXED", `Expected PDF INDEXED, got ${pdfResult.source.status}: ${pdfResult.source.error_message}`);
    assert(pdfResult.chunks?.length === 2, `Expected 2 PDF chunks, got ${pdfResult.chunks?.length}`);
    assert(
      pdfResult.chunks[0].locator.includes("Page 1") &&
        pdfResult.chunks[0].metadata.page === 1 &&
        pdfResult.chunks[1].locator.includes("Page 2") &&
        pdfResult.chunks[1].metadata.page === 2,
      "PDF chunks must have Page 1 / Page 2 locators and metadata.page.",
    );

    const stagedAfterValidPdf = await query(
      `SELECT 1 FROM source_ingestion_payloads WHERE source_id = $1`,
      [pdfCreated.source.id],
    );
    assert(stagedAfterValidPdf.rowCount === 0, "Staged PDF payload must be deleted after INDEXED.");
    console.log("  [PASS] Valid 2-page PDF extracted, indexed with Page 1/Page 2 locators, staging cleaned.");

    // Blank/scanned PDF (0 extractable text)
    const emptyPdfBytes = buildMinimalPdf([""]);
    const emptyPdfForm = new FormData();
    emptyPdfForm.append("title", "Scanned Blank PDF");
    emptyPdfForm.append("source_type", "pdf");
    emptyPdfForm.append("access_level", "public");
    emptyPdfForm.append(
      "file",
      new Blob([new Uint8Array(emptyPdfBytes)], { type: "application/pdf" }),
      "scanned.pdf",
    );

    const emptyPdfResp = await fetch(`${baseUrl}/api/sources`, {
      method: "POST",
      headers: adminHeaders,
      body: emptyPdfForm,
    });
    assert(emptyPdfResp.status === 202, `Expected 202 for scanned PDF upload, got ${emptyPdfResp.status}`);
    const emptyPdfCreated = (await emptyPdfResp.json()) as { source: { id: string } };

    const emptyPdfResult = await pollSourceUntilTerminal(baseUrl, emptyPdfCreated.source.id, adminHeaders);
    assert(
      emptyPdfResult.source.status === "FAILED",
      `Expected FAILED for empty/scanned PDF, got ${emptyPdfResult.source.status}`,
    );
    assert(
      Boolean(emptyPdfResult.source.error_message?.toLowerCase().includes("no extractable text")),
      `Expected clear error_message for empty PDF, got: ${emptyPdfResult.source.error_message}`,
    );

    const stagedAfterFailedPdf = await query(
      `SELECT 1 FROM source_ingestion_payloads WHERE source_id = $1`,
      [emptyPdfCreated.source.id],
    );
    assert(stagedAfterFailedPdf.rowCount === 0, "Staged PDF payload must be deleted after FAILED.");
    console.log(`  [PASS] Empty/scanned PDF transitioned cleanly to FAILED ("${emptyPdfResult.source.error_message}").`);

    // -------------------------------------------------------------------------
    // 3. YouTube Pasted Transcript Timestamp Chunking (?t=<seconds>s metadata)
    // -------------------------------------------------------------------------
    console.log("\n[Test 3] YouTube pasted transcript timestamp chunking & deep-link metadata");

    const ytTranscript = `00:00 Welcome to the Margin architecture walkthrough covering pgvector indexing.
00:45 We enforce workspace_id and access_level filtering inside both CTEs before ranking.
02:05 Moving on to bounded agent execution with Gemini 3.8 Flash and thinkingLevel controls.
03:15 Every write action creates a PENDING_APPROVAL decision memo requiring human review.
04:10 Finally, we review append-only audit logs and latency telemetry in query_traces.
`;

    const ytResp = await fetch(`${baseUrl}/api/sources`, {
      method: "POST",
      headers: { ...adminHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Margin Architecture Talk",
        source_type: "youtube",
        access_level: "public",
        source_url: "https://youtu.be/dQw4w9WgXcQ",
        transcript: ytTranscript,
      }),
    });
    assert(ytResp.status === 202, `Expected 202 for YouTube upload, got ${ytResp.status}`);
    const ytCreated = (await ytResp.json()) as { source: { id: string } };

    const ytResult = await pollSourceUntilTerminal(baseUrl, ytCreated.source.id, adminHeaders);
    assert(ytResult.source.status === "INDEXED", `Expected YouTube INDEXED, got ${ytResult.source.status}: ${ytResult.source.error_message}`);
    assert((ytResult.chunks?.length ?? 0) >= 3, `Expected >= 3 timestamp windows, got ${ytResult.chunks?.length}`);
    assert(
      ytResult.source.source_url === "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      `Expected canonical YouTube watch URL, got ${ytResult.source.source_url}`,
    );

    const secondWindow = ytResult.chunks![1];
    assert(
      secondWindow.metadata.timestampParam === "?t=125s" &&
        secondWindow.metadata.startSeconds === 125 &&
        !secondWindow.locator.includes("?t="),
      `Expected clean locator + ?t=125s metadata, got locator="${secondWindow.locator}" metadata=${JSON.stringify(secondWindow.metadata)}`,
    );
    const deepLink = buildYoutubeDeepLink(
      ytResult.source.source_url!,
      Number(secondWindow.metadata.startSeconds),
    );
    assert(
      deepLink === "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=125s",
      `Unexpected YouTube deep link: ${deepLink}`,
    );
    console.log(`  [PASS] YouTube transcript indexed (${ytResult.chunks!.length} windows), deepLink="${deepLink}".`);

    // -------------------------------------------------------------------------
    // 4. GitHub Webhook HMAC (401), Ping (200), Push Ingestion (200), Replay Dedup (200), Removal & Auth/Audit
    // -------------------------------------------------------------------------
    console.log("\n[Test 4] GitHub webhook HMAC, ingestion, replay dedup, removal & auth/audit checks");

    const pushBody = JSON.stringify({
      ref: "refs/heads/main",
      after: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
      deleted: false,
      repository: {
        full_name: "acme/margin-docs",
        private: false,
        default_branch: "main",
      },
      commits: [
        {
          id: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
          added: ["docs/runbook.md", "src/ignore.ts"],
          modified: [],
          removed: [],
        },
      ],
    });

    // 4a. Invalid HMAC -> 401
    const badHmacResp = await fetch(`${baseUrl}/api/webhooks/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-github-event": "push",
        "x-github-delivery": `bad-sig-${randomUUID()}`,
        "x-hub-signature-256": "sha256=0000000000000000000000000000000000000000000000000000000000000000",
      },
      body: pushBody,
    });
    assert(badHmacResp.status === 401, `Expected 401 for invalid HMAC, got ${badHmacResp.status}`);

    // 4b. Valid ping -> 200 { ok: true, event: 'ping' }
    const pingBody = JSON.stringify({ zen: "Keep it logically awesome." });
    const pingResp = await fetch(`${baseUrl}/api/webhooks/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-github-event": "ping",
        "x-hub-signature-256": signGitHubBody(pingBody, webhookSecret),
      },
      body: pingBody,
    });
    assert(pingResp.status === 200, `Expected 200 for ping, got ${pingResp.status}`);
    const pingData = (await pingResp.json()) as { ok: boolean; event: string };
    assert(pingData.ok && pingData.event === "ping", "Ping response mismatch.");

    // 4c. Valid push -> 200 & indexed
    const pushDeliveryId = `gh-push-${randomUUID()}`;
    testDeliveryIds.push(pushDeliveryId);
    const validPushResp = await fetch(`${baseUrl}/api/webhooks/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-github-event": "push",
        "x-github-delivery": pushDeliveryId,
        "x-hub-signature-256": signGitHubBody(pushBody, webhookSecret),
      },
      body: pushBody,
    });
    assert(validPushResp.status === 200, `Expected 200 for valid push, got ${validPushResp.status}`);
    const pushData = (await validPushResp.json()) as {
      ok: boolean;
      deduplicated: boolean;
      enqueued: Array<{ sourceId: string; path: string }>;
    };
    assert(
      pushData.ok && !pushData.deduplicated && pushData.enqueued.length === 1,
      `Expected 1 enqueued markdown file, got ${JSON.stringify(pushData)}`,
    );

    const ghSourceId = pushData.enqueued[0].sourceId;
    const ghResult = await pollSourceUntilTerminal(baseUrl, ghSourceId, adminHeaders);
    assert(ghResult.source.status === "INDEXED", `Expected GitHub source INDEXED, got ${ghResult.source.status}: ${ghResult.source.error_message}`);
    assert(
      ghResult.source.source_url === "github://acme/margin-docs/docs/runbook.md" &&
        (ghResult.chunks?.length ?? 0) >= 2,
      "GitHub source_url and indexed chunks mismatch.",
    );

    // 4d. Duplicate delivery replay -> 200 { deduplicated: true }
    const replayResp = await fetch(`${baseUrl}/api/webhooks/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-github-event": "push",
        "x-github-delivery": pushDeliveryId,
        "x-hub-signature-256": signGitHubBody(pushBody, webhookSecret),
      },
      body: pushBody,
    });
    assert(replayResp.status === 200, `Expected 200 on replay, got ${replayResp.status}`);
    const replayData = (await replayResp.json()) as { deduplicated: boolean };
    assert(replayData.deduplicated === true, "Expected deduplicated === true on delivery replay.");

    // 4e. Follow-up push removing docs/runbook.md -> source deleted + audit_logs
    const removeDeliveryId = `gh-remove-${randomUUID()}`;
    testDeliveryIds.push(removeDeliveryId);
    const removeBody = JSON.stringify({
      ref: "refs/heads/main",
      after: "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3",
      deleted: false,
      repository: {
        full_name: "acme/margin-docs",
        private: false,
        default_branch: "main",
      },
      commits: [
        {
          id: "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3",
          added: [],
          modified: [],
          removed: ["docs/runbook.md"],
        },
      ],
    });
    const removeResp = await fetch(`${baseUrl}/api/webhooks/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-github-event": "push",
        "x-github-delivery": removeDeliveryId,
        "x-hub-signature-256": signGitHubBody(removeBody, webhookSecret),
      },
      body: removeBody,
    });
    assert(removeResp.status === 200, `Expected 200 for removal push, got ${removeResp.status}`);
    const removeData = (await removeResp.json()) as { deleted: Array<{ sourceId: string }> };
    assert(removeData.deleted.length === 1 && removeData.deleted[0].sourceId === ghSourceId, "Expected GitHub source deletion.");

    const ghAuditRes = await query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE workspace_id = $1 AND resource_id = $2 ORDER BY created_at ASC`,
      [TEST_WORKSPACE, ghSourceId],
    );
    const ghActions = ghAuditRes.rows.map((r) => r.action);
    assert(
      ghActions.includes("github.source_enqueued") && ghActions.includes("github.source_deleted"),
      `Expected github audit_logs entries, got: ${JSON.stringify(ghActions)}`,
    );
    console.log("  [PASS] GitHub webhook HMAC (401), ping (200), push sync (INDEXED), replay dedup (200), removal & audit_logs verified.");

    // 4f. Auth & DELETE audit_logs checks
    const invalidTokenResp = await fetch(`${baseUrl}/api/sources`, {
      headers: { Authorization: "Bearer definitely-wrong-token" },
    });
    assert(invalidTokenResp.status === 401, `Expected 401 for invalid token, got ${invalidTokenResp.status}`);

    const publicPrivateWriteResp = await fetch(`${baseUrl}/api/sources`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Unauthorized Private Doc",
        source_type: "markdown",
        access_level: "private",
        content: "# Secret",
      }),
    });
    assert(
      publicPrivateWriteResp.status === 403,
      `Expected 403 for unauthenticated private write, got ${publicPrivateWriteResp.status}`,
    );

    const publicDeleteResp = await fetch(`${baseUrl}/api/sources/${mdCreated.source.id}`, {
      method: "DELETE",
    });
    assert(
      publicDeleteResp.status === 403,
      `Expected 403 for unauthenticated DELETE, got ${publicDeleteResp.status}`,
    );

    const adminDeleteResp = await fetch(`${baseUrl}/api/sources/${mdCreated.source.id}`, {
      method: "DELETE",
      headers: adminHeaders,
    });
    assert(adminDeleteResp.status === 200, `Expected 200 for admin DELETE, got ${adminDeleteResp.status}`);

    const deleteAuditRes = await query<{ action: string; actor: string }>(
      `SELECT action, actor FROM audit_logs WHERE workspace_id = $1 AND resource_id = $2`,
      [TEST_WORKSPACE, mdCreated.source.id],
    );
    assert(
      deleteAuditRes.rows.some((r) => r.action === "source.deleted" && r.actor === "admin"),
      "Expected append-only audit_logs row for DELETE /api/sources/[id].",
    );
    console.log("  [PASS] Auth guards (401 invalid token, 403 unauth private/DELETE) and DELETE audit_logs verified.");

    console.log("\nALL DAY-2 VERIFICATION ASSERTIONS PASSED!");
  } catch (error) {
    console.error("\n[DAY-2 VERIFICATION FAILED]", error);
    if (nextLogs.trim()) {
      console.error("\n--- Spawned Next.js Server Logs (tail) ---");
      console.error(nextLogs.slice(-3000));
    }
    process.exitCode = 1;
  } finally {
    await cleanup();
  }
}

void main();
