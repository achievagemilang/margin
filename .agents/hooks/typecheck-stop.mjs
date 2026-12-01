import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_CONSECUTIVE_CONTINUES = 2;
const MAX_OUTPUT_LINES = 30;

function allow() {
  process.stdout.write(`${JSON.stringify({ decision: "allow" })}\n`);
  process.exit(0);
}

function getCounterFilePath(conversationId) {
  const safeId = createHash("sha256")
    .update(String(conversationId || "default"))
    .digest("hex")
    .slice(0, 16);
  return path.join(os.tmpdir(), `margin-tsc-stop-${safeId}.json`);
}

function readContinueCount(counterPath) {
  try {
    if (!existsSync(counterPath)) return 0;
    const data = JSON.parse(readFileSync(counterPath, "utf8"));
    return typeof data?.count === "number" && Number.isFinite(data.count) ? data.count : 0;
  } catch {
    return 0;
  }
}

function writeContinueCount(counterPath, count) {
  try {
    writeFileSync(counterPath, JSON.stringify({ count, updatedAt: Date.now() }), "utf8");
  } catch {
    // Non-fatal if temp directory is not writable.
  }
}

function clearContinueCount(counterPath) {
  try {
    if (existsSync(counterPath)) {
      rmSync(counterPath, { force: true });
    }
  } catch {
    // Non-fatal.
  }
}

function resolveRepoRoot(payload) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const fallbackRoot = path.resolve(scriptDir, "..", "..");

  const candidates = [
    typeof payload?.cwd === "string" ? payload.cwd : null,
    Array.isArray(payload?.workspacePaths) && typeof payload.workspacePaths[0] === "string"
      ? payload.workspacePaths[0]
      : null,
    fallbackRoot,
  ].filter(Boolean);

  for (const dir of candidates) {
    if (existsSync(path.join(dir, "tsconfig.json"))) {
      return dir;
    }
  }

  return fallbackRoot;
}

function main() {
  let payload = {};
  try {
    const rawStdin = readFileSync(0, "utf8").trim();
    if (rawStdin) {
      payload = JSON.parse(rawStdin);
    }
  } catch {
    allow();
  }

  // Only run on normal turn completion and never re-trigger when already continuing.
  if (payload.continuationActive === true) {
    allow();
  }
  if (
    typeof payload.terminationReason === "string" &&
    payload.terminationReason.length > 0 &&
    payload.terminationReason !== "NO_TOOL_CALL"
  ) {
    allow();
  }

  const repoRoot = resolveRepoRoot(payload);
  if (!existsSync(path.join(repoRoot, "tsconfig.json"))) {
    allow();
  }

  const counterPath = getCounterFilePath(payload.conversationId);
  const currentCount = readContinueCount(counterPath);
  if (currentCount >= MAX_CONSECUTIVE_CONTINUES) {
    clearContinueCount(counterPath);
    allow();
  }

  const tsc = spawnSync("npx", ["tsc", "--noEmit", "--pretty", "false"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 25_000,
    maxBuffer: 1024 * 1024,
  });

  if (tsc.status === 0) {
    clearContinueCount(counterPath);
    allow();
  }

  const combined = `${tsc.stdout || ""}\n${tsc.stderr || ""}`
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .slice(0, MAX_OUTPUT_LINES)
    .join("\n");

  if (!combined) {
    allow();
  }

  writeContinueCount(counterPath, currentCount + 1);
  process.stdout.write(
    `${JSON.stringify({
      decision: "continue",
      reason: `Fix these TypeScript errors:\n${combined}`,
    })}\n`,
  );
  process.exit(0);
}

try {
  main();
} catch {
  allow();
}
