import { Pool, type PoolClient, type PoolConfig, type QueryResult, type QueryResultRow } from "pg";

declare global {
  var __marginPgPool: Pool | undefined;
}

const DEFAULT_SERVERLESS_POOL_MAX = 5;
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "postgres"]);

function parsePoolMax(): number {
  const raw = process.env.PG_POOL_MAX?.trim();
  if (!raw) {
    return DEFAULT_SERVERLESS_POOL_MAX;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_SERVERLESS_POOL_MAX;
  }
  return Math.min(20, parsed);
}

export function buildPoolConfig(connectionStringOverride?: string): PoolConfig {
  const rawConnectionString = (connectionStringOverride ?? process.env.DATABASE_URL)?.trim();
  if (!rawConnectionString) {
    throw new Error("DATABASE_URL is not set. Configure it in .env.local or your environment.");
  }

  let parsedUrl: URL | null = null;
  try {
    parsedUrl = new URL(rawConnectionString);
  } catch {
    parsedUrl = null;
  }

  const hostname = parsedUrl?.hostname.toLowerCase() ?? "";
  const sslMode = parsedUrl?.searchParams.get("sslmode")?.trim().toLowerCase() ?? "";
  const isLocalHost = LOCAL_HOSTNAMES.has(hostname);

  const requiresSsl =
    sslMode === "require" ||
    sslMode === "verify-ca" ||
    sslMode === "verify-full" ||
    (!isLocalHost && sslMode !== "disable");

  let effectiveConnectionString = rawConnectionString;
  if (requiresSsl && parsedUrl && parsedUrl.searchParams.has("sslmode")) {
    // Strip sslmode from the URL passed to pg.Pool so pg-connection-string does not
    // override our explicit `ssl: { rejectUnauthorized }` setting below.
    const cleanUrl = new URL(parsedUrl.toString());
    cleanUrl.searchParams.delete("sslmode");
    effectiveConnectionString = cleanUrl.toString();
  }

  const rejectUnauthorized =
    (process.env.PG_SSL_REJECT_UNAUTHORIZED ?? "true").trim().toLowerCase() !== "false";

  return {
    connectionString: effectiveConnectionString,
    max: parsePoolMax(),
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true,
    ...(requiresSsl ? { ssl: { rejectUnauthorized } } : {}),
  };
}

export function getPool(): Pool {
  if (!globalThis.__marginPgPool) {
    globalThis.__marginPgPool = new Pool(buildPoolConfig());
  }
  return globalThis.__marginPgPool;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: readonly unknown[] = [],
): Promise<QueryResult<T>> {
  return getPool().query<T>(text, params as unknown[]);
}

export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
  options?: { readOnly?: boolean },
): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query(options?.readOnly ? "BEGIN TRANSACTION READ ONLY" : "BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback errors so the original error surfaces.
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function closePool(): Promise<void> {
  if (globalThis.__marginPgPool) {
    const pool = globalThis.__marginPgPool;
    globalThis.__marginPgPool = undefined;
    await pool.end();
  }
}
