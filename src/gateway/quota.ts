import type { Redis } from "ioredis";

// A single Redis key and Redis TIME keep checking and debiting both balances atomic.
const bucket = `
local capacityR, capacityT, cost, extra = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local clock = redis.call('TIME')
local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
local values = redis.call('HMGET', KEYS[1], 'r', 't', 'ms')
local previous = tonumber(values[3]) or now
now = math.max(now, previous)
local elapsed = now - previous
local r = math.min(capacityR, (tonumber(values[1]) or capacityR) + elapsed * capacityR / 60000)
local t = math.min(capacityT, (tonumber(values[2]) or capacityT) + elapsed * capacityT / 60000)
local delay = 0
if extra > 0 then
  t = t - extra
elseif r < 1 or t < cost then
  delay = math.max((1 - r) * 60 / capacityR, (cost - t) * 60 / capacityT)
else
  r = r - 1
  t = t - cost
end
-- Preserve debt until it has refilled, plus one minute to tolerate idle periods.
local ttl = math.ceil(120000 + math.max(0, -t) * 60000 / capacityT)
redis.call('HSET', KEYS[1], 'r', r, 't', t, 'ms', now)
redis.call('PEXPIRE', KEYS[1], ttl)
return math.ceil(delay)
`;

type BucketRedis = Redis & {
  gatewayBucket(
    key: string,
    rpm: number,
    tpm: number,
    cost: number,
    extra: number,
  ): Promise<number>;
};

export class Quota {
  private readonly redis: BucketRedis;

  constructor(redis: Redis) {
    redis.defineCommand("gatewayBucket", { numberOfKeys: 1, lua: bucket });
    this.redis = redis as BucketRedis;
  }

  /** A write, because a full Redis still answers a ping. */
  async ready(): Promise<void> {
    await this.redis.set("tb:ready", "1", "EX", 60);
  }

  async admit(
    id: string,
    rpm: number,
    tpm: number,
    tokens: number,
  ): Promise<number> {
    if (tokens > tpm) {
      return 60;
    }
    return this.redis.gatewayBucket(`tb:quota:${id}`, rpm, tpm, tokens, 0);
  }

  async accountOverage(
    id: string,
    rpm: number,
    tpm: number,
    tokens: number,
  ): Promise<void> {
    await this.redis.gatewayBucket(`tb:quota:${id}`, rpm, tpm, 0, tokens);
  }
}
