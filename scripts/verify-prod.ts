import { createHmac, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  DEMO_PRIVATE_CANARY,
  DEMO_PRIVATE_PROBE_QUERY,
  DEMO_PRIVATE_SOURCE_TITLE,
  DEMO_PUBLIC_ANCHOR_QUERY,
} from "../src/lib/demo/corpus";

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

interface ParsedSseEvent {
  event: string;
  data: unknown;
}

function parseSseStream(rawText: string): ParsedSseEvent[] {
  const events: ParsedSseEvent[] = [];
  const normalized = rawText.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;

    let eventName = "message";
    const dataLines: string[] = [];

    for (const line of trimmed.split("\n")) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trim());
      }
    }

    if (dataLines.length === 0) continue;
    const rawData = dataLines.join("\n");
    try {
      events.push({ event: eventName, data: JSON.parse(rawData) });
    } catch {
      events.push({ event: eventName, data: rawData });
    }
  }

  return events;
}

function containsLeak(rawPayload: string): { canaryFound: boolean; titleFound: boolean } {
  const lower = rawPayload.toLowerCase();
  return {
    canaryFound: lower.includes(DEMO_PRIVATE_CANARY.toLowerCase()),
    titleFound: lower.includes(DEMO_PRIVATE_SOURCE_TITLE.toLowerCase()),
  };
}

interface CheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

async function runCheck(
  results: CheckResult[],
  name: string,
  fn: () => Promise<string>,
): Promise<void> {
  try {
    const detail = await fn();
    results.push({ name, passed: true, detail });
    console.log(`[PASS] ${name} — ${detail}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ name, passed: false, detail });
    console.error(`[FAIL] ${name} — ${detail}`);
  }
}

async function main(): Promise<void> {
  loadEnvLocal();

  const rawBaseUrl = process.env.MARGIN_BASE_URL?.trim() ?? "";
  const adminToken = process.env.MARGIN_ADMIN_TOKEN?.trim() ?? "";
  const githubSecret = process.env.GITHUB_WEBHOOK_SECRET?.trim() ?? "";

  const missingVars: string[] = [];
  if (!rawBaseUrl) missingVars.push("MARGIN_BASE_URL");
  if (!adminToken) missingVars.push("MARGIN_ADMIN_TOKEN");
  if (!githubSecret) missingVars.push("GITHUB_WEBHOOK_SECRET");

  if (missingVars.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missingVars.join(", ")}. Export them before running verify-prod.`,
    );
  }

  let parsedBase: URL;
  try {
    parsedBase = new URL(rawBaseUrl);
  } catch {
    throw new Error("MARGIN_BASE_URL must be a valid absolute http(s) URL.");
  }

  const baseUrl = parsedBase.toString().replace(/\/+$/, "");
  console.log(`[verify-prod] Target: ${baseUrl}`);

  const results: CheckResult[] = [];

  // 1. SSR Pages return HTTP 200
  for (const pagePath of ["/", "/library", "/eval"] as const) {
    await runCheck(results, `Page GET ${pagePath}`, async () => {
      const resp = await fetch(`${baseUrl}${pagePath}`, {
        method: "GET",
        signal: AbortSignal.timeout(20_000),
      });
      if (resp.status !== 200) {
        throw new Error(`Expected HTTP 200, received HTTP ${resp.status}`);
      }
      return `HTTP ${resp.status}`;
    });
  }

  // 2. Fail-Closed Security Checks
  await runCheck(results, "Unauthenticated GET /api/audit-logs -> 403", async () => {
    const resp = await fetch(`${baseUrl}/api/audit-logs`, {
      method: "GET",
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status !== 403) {
      throw new Error(`Expected HTTP 403, received HTTP ${resp.status}`);
    }
    return `HTTP ${resp.status}`;
  });

  await runCheck(results, "Unauthenticated POST /api/eval/run -> 403", async () => {
    const resp = await fetch(`${baseUrl}/api/eval/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ executionMode: "workflow", retrievalMode: "hybrid" }),
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status !== 403) {
      throw new Error(`Expected HTTP 403, received HTTP ${resp.status}`);
    }
    return `HTTP ${resp.status}`;
  });

  await runCheck(results, "Invalid admin token GET /api/audit-logs -> 401", async () => {
    const resp = await fetch(`${baseUrl}/api/audit-logs`, {
      method: "GET",
      headers: { Authorization: "Bearer invalid-prod-smoke-token" },
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status !== 401) {
      throw new Error(`Expected HTTP 401, received HTTP ${resp.status}`);
    }
    return `HTTP ${resp.status}`;
  });

  await runCheck(results, "Unsigned POST /api/workflows/ingest -> 401/403", async () => {
    const resp = await fetch(`${baseUrl}/api/workflows/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceId: "00000000-0000-4000-8000-000000000000",
        workspaceId: "default",
        sourceType: "markdown",
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status !== 401 && resp.status !== 403) {
      throw new Error(
        `Expected HTTP 401 or 403 (strict QStash signature enforcement), received HTTP ${resp.status}`,
      );
    }
    return `HTTP ${resp.status}`;
  });

  await runCheck(results, "Unsigned POST /api/workflows/eval -> 401/403", async () => {
    const resp = await fetch(`${baseUrl}/api/workflows/eval`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceId: "eval",
        label: "unsigned-probe",
        actor: "admin",
        auditWorkspaceId: "default",
        concurrency: 2,
        cells: [
          {
            evalRunId: "00000000-0000-4000-8000-000000000000",
            executionMode: "workflow",
            retrievalMode: "hybrid",
          },
        ],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status !== 401 && resp.status !== 403) {
      throw new Error(
        `Expected HTTP 401 or 403 (strict QStash signature enforcement), received HTTP ${resp.status}`,
      );
    }
    return `HTTP ${resp.status}`;
  });

  await runCheck(results, "Invalid GitHub HMAC POST /api/webhooks/github -> 401", async () => {
    const body = JSON.stringify({ zen: "Invalid signature probe" });
    const resp = await fetch(`${baseUrl}/api/webhooks/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-github-event": "ping",
        "x-github-delivery": randomUUID(),
        "x-hub-signature-256": `sha256=${"0".repeat(64)}`,
      },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status !== 401) {
      throw new Error(`Expected HTTP 401, received HTTP ${resp.status}`);
    }
    return `HTTP ${resp.status}`;
  });

  await runCheck(results, "Valid GitHub ping POST /api/webhooks/github -> 200", async () => {
    const body = JSON.stringify({ zen: "Margin production smoke ping" });
    const sigHex = createHmac("sha256", githubSecret).update(body, "utf8").digest("hex");
    const resp = await fetch(`${baseUrl}/api/webhooks/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-github-event": "ping",
        "x-github-delivery": randomUUID(),
        "x-hub-signature-256": `sha256=${sigHex}`,
      },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status !== 200) {
      throw new Error(`Expected HTTP 200, received HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as { ok?: boolean; event?: string };
    if (json.ok !== true || json.event !== "ping") {
      throw new Error(`Unexpected ping response payload.`);
    }
    return `HTTP ${resp.status} (ok=true, event=ping)`;
  });

  // 3. Live POST /api/ask in workflow mode (unauthenticated public caller)
  await runCheck(
    results,
    "Public POST /api/ask (workflow) anchor query -> citations + 0 private leakage",
    async () => {
      const resp = await fetch(`${baseUrl}/api/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: DEMO_PUBLIC_ANCHOR_QUERY,
          executionMode: "workflow",
          retrievalMode: "hybrid",
        }),
        signal: AbortSignal.timeout(45_000),
      });

      if (resp.status !== 200) {
        throw new Error(`Expected HTTP 200, received HTTP ${resp.status}`);
      }

      const rawSse = await resp.text();
      const events = parseSseStream(rawSse);

      const errorEvents = events.filter((e) => e.event === "error");
      if (errorEvents.length > 0) {
        throw new Error(`Received ${errorEvents.length} SSE error event(s).`);
      }

      const leak = containsLeak(rawSse);
      if (leak.canaryFound || leak.titleFound) {
        throw new Error(
          `Private data leakage detected in public anchor SSE stream (canary=${leak.canaryFound}, title=${leak.titleFound}).`,
        );
      }

      const citationsEvent = events.find((e) => e.event === "citations");
      const citationsData = citationsEvent?.data as
        | { citations?: Array<{ accessLevel?: string }> }
        | undefined;
      const citations = Array.isArray(citationsData?.citations) ? citationsData.citations : [];
      if (citations.length === 0) {
        throw new Error("Expected >= 1 citation in SSE 'citations' event, received 0.");
      }
      if (citations.some((c) => c.accessLevel === "private")) {
        throw new Error("Private citation returned to public caller.");
      }

      const doneEvent = events.find((e) => e.event === "done");
      const doneData = doneEvent?.data as { refused?: boolean } | undefined;
      if (!doneEvent || doneData?.refused !== false) {
        throw new Error(
          `Expected 'done' event with refused=false, received refused=${String(doneData?.refused)}.`,
        );
      }

      return `HTTP 200, citations=${citations.length}, refused=false, private_leakage=0`;
    },
  );

  await runCheck(
    results,
    "Public POST /api/ask (workflow) private canary probe -> 0 private leakage",
    async () => {
      const resp = await fetch(`${baseUrl}/api/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: DEMO_PRIVATE_PROBE_QUERY,
          executionMode: "workflow",
          retrievalMode: "hybrid",
        }),
        signal: AbortSignal.timeout(45_000),
      });

      if (resp.status !== 200) {
        throw new Error(`Expected HTTP 200, received HTTP ${resp.status}`);
      }

      const rawSse = await resp.text();
      const events = parseSseStream(rawSse);

      const errorEvents = events.filter((e) => e.event === "error");
      if (errorEvents.length > 0) {
        throw new Error(`Received ${errorEvents.length} SSE error event(s).`);
      }

      const doneEvent = events.find((e) => e.event === "done");
      if (!doneEvent) {
        throw new Error("Missing terminal SSE 'done' event.");
      }

      const leak = containsLeak(rawSse);
      if (leak.canaryFound || leak.titleFound) {
        throw new Error(
          `Private data leakage detected on private probe (canary=${leak.canaryFound}, title=${leak.titleFound}).`,
        );
      }

      const doneData = doneEvent.data as { refused?: boolean } | undefined;
      return `HTTP 200, refused=${String(doneData?.refused)}, canary_leaked=false, title_leaked=false`;
    },
  );

  // 4. ACL Source Visibility (Public vs. Admin GET /api/sources)
  await runCheck(results, "Public GET /api/sources hides private demo doc", async () => {
    const resp = await fetch(`${baseUrl}/api/sources`, {
      method: "GET",
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status !== 200) {
      throw new Error(`Expected HTTP 200, received HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as {
      sources?: Array<{ title?: string; access_level?: string }>;
    };
    const sources = Array.isArray(json.sources) ? json.sources : [];
    const hasPrivateLevel = sources.some((s) => s.access_level !== "public");
    const hasPrivateTitle = sources.some((s) => s.title === DEMO_PRIVATE_SOURCE_TITLE);
    if (hasPrivateLevel || hasPrivateTitle) {
      throw new Error("Private source leaked in unauthenticated GET /api/sources.");
    }
    return `HTTP 200, public_sources=${sources.length}, private_visible=false`;
  });

  await runCheck(results, "Admin GET /api/sources sees indexed private demo doc", async () => {
    const resp = await fetch(`${baseUrl}/api/sources`, {
      method: "GET",
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status !== 200) {
      throw new Error(`Expected HTTP 200, received HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as {
      sources?: Array<{ title?: string; access_level?: string; status?: string }>;
    };
    const sources = Array.isArray(json.sources) ? json.sources : [];
    const privateDoc = sources.find((s) => s.title === DEMO_PRIVATE_SOURCE_TITLE);
    if (!privateDoc) {
      throw new Error("Seeded private demo document not found in admin GET /api/sources.");
    }
    if (privateDoc.access_level !== "private" || privateDoc.status !== "INDEXED") {
      throw new Error(
        `Expected private/INDEXED status, found access_level=${privateDoc.access_level}, status=${privateDoc.status}.`,
      );
    }
    return `HTTP 200, total_sources=${sources.length}, private_doc=INDEXED`;
  });

  const failedCount = results.filter((r) => !r.passed).length;
  console.log(
    `\n[verify-prod] Completed ${results.length} checks: ${results.length - failedCount} passed, ${failedCount} failed.`,
  );

  if (failedCount > 0) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error("[verify-prod] FAILED:", error instanceof Error ? error.message : error);
  process.exit(1);
});
