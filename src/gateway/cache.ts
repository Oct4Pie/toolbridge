import type { Redis } from "ioredis";

// Quotas share this Redis and refuse every request when it is full, so the
// cache takes nothing more once half of it is used.
const store = `
local memory = redis.call('INFO', 'memory')
local limit = tonumber(string.match(memory, 'maxmemory:(%d+)'))
local used = tonumber(string.match(memory, 'used_memory:(%d+)')) + #ARGV[1]
if limit > 0 and used > limit / 2 then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return 1
`;

type CacheRedis = Redis & {
  gatewayCacheStore(key: string, value: string, ttl: number): Promise<number>;
};

export class ReplyCache {
  private readonly redis: CacheRedis;

  constructor(redis: Redis) {
    redis.defineCommand("gatewayCacheStore", { numberOfKeys: 1, lua: store });
    this.redis = redis as CacheRedis;
  }

  async read(key: string): Promise<string | null> {
    return this.redis.get(key);
  }

  /** Whether there was room for the reply. */
  async store(key: string, value: string, ttl: number): Promise<boolean> {
    return (await this.redis.gatewayCacheStore(key, value, ttl)) === 1;
  }
}
