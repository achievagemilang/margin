import { Pool, type PoolClient, type PoolConfig, type QueryResult, type QueryResultRow } from "pg";

declare global {
  var __marginPgPool: Pool | undefined;
}

function buildPoolConfig(): PoolConfig {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set. Configure it in .env.local or your environment.");
  }

  const isLocalHost =
    connectionString.includes("localhost") ||
    connectionString.includes("127.0.0.1") ||
    connectionString.includes("@postgres:");

  const requiresSsl =
    connectionString.includes("sslmode=require") ||
    connectionString.includes("sslmode=verify-full") ||
    (!isLocalHost && !connectionString.includes("sslmode=disable"));

  return {
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...(requiresSsl ? { ssl: { rejectUnauthorized: false } } : {}),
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
