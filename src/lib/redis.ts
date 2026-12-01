import { Redis } from "@upstash/redis";

export interface MarginCacheClient {
  readonly isEnabled: boolean;
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, ttlSeconds?: number): Promise<"OK" | null>;
  del(...keys: string[]): Promise<number>;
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
  };

  return cachedClient;
}

export function resetRedisClientForTesting(): void {
  cachedClient = undefined;
}
