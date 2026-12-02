import { Redis } from "@upstash/redis";

export interface FixedWindowIncrementResult {
  count: number;
  ttlSeconds: number;
}

export interface MarginCacheClient {
  readonly isEnabled: boolean;
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, ttlSeconds?: number): Promise<"OK" | null>;
  del(...keys: string[]): Promise<number>;
  incrementWindow(key: string, windowSeconds: number): Promise<FixedWindowIncrementResult | null>;
}

const noopClient: MarginCacheClient = {
  isEnabled: false,
  async get<T>(_key: string): Promise<T | null> {
    void _key;
    return null;
  },
  async set<T>(_key: string, _value: T, _ttlSeconds?: number): Promise<"OK" | null> {
    void _key;
    void _value;
    void _ttlSeconds;
    return "OK";
  },
  async del(..._keys: string[]): Promise<number> {
    void _keys;
    return 0;
  },
  async incrementWindow(
    _key: string,
    _windowSeconds: number,
  ): Promise<FixedWindowIncrementResult | null> {
    void _key;
    void _windowSeconds;
    return null;
  },
};

let cachedClient: MarginCacheClient | undefined;

export function getRedisClient(): MarginCacheClient {
  if (cachedClient) {
    return cachedClient;
  }

  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();

  if (!url || !token) {
    cachedClient = noopClient;
    return cachedClient;
  }

  const redis = new Redis({ url, token });

  cachedClient = {
    isEnabled: true,
    async get<T>(key: string): Promise<T | null> {
      return (await redis.get<T>(key)) ?? null;
    },
    async set<T>(key: string, value: T, ttlSeconds?: number): Promise<"OK" | null> {
      if (ttlSeconds && ttlSeconds > 0) {
        const res = await redis.set(key, value, { ex: ttlSeconds });
        return res === "OK" ? "OK" : null;
      }
      const res = await redis.set(key, value);
      return res === "OK" ? "OK" : null;
    },
    async del(...keys: string[]): Promise<number> {
      if (keys.length === 0) return 0;
      return redis.del(...keys);
    },
    async incrementWindow(
      key: string,
      windowSeconds: number,
    ): Promise<FixedWindowIncrementResult | null> {
      const safeWindow = Math.max(1, Math.floor(windowSeconds));
      const pipeline = redis.pipeline();
      pipeline.incr(key);
      pipeline.ttl(key);
      const [rawCount, rawTtl] = await pipeline.exec<[number, number]>();
      const count = Number(rawCount);
      let ttlSeconds = Number(rawTtl);

      if (!Number.isFinite(count)) {
        return null;
      }

      if (count === 1 || !Number.isFinite(ttlSeconds) || ttlSeconds < 0) {
        await redis.expire(key, safeWindow);
        ttlSeconds = safeWindow;
      }

      return { count, ttlSeconds };
    },
  };

  return cachedClient;
}

export function resetRedisClientForTesting(): void {
  cachedClient = undefined;
}
