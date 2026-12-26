import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";

import { ReplyCache } from "../../gateway/cache.js";
import { Quota } from "../../gateway/quota.js";

import { local } from "./fixtures.js";

describe("cache in the Redis that also has the quotas", () => {
  const redis = new Redis(local.redisUrl);
  const cache = new ReplyCache(redis);
  const quota = new Quota(redis);
  const reply = "a".repeat(100_000);
  const keys: string[] = [];

  const usedMemory = async () =>
    Number(/used_memory:(\d+)/.exec(await redis.info("memory"))?.[1]);
  const store = async () => {
    const key = `tb:cache:test:${randomUUID()}`;
    keys.push(key);
    return cache.store(key, reply, 60);
  };

  afterEach(async () => {
    await redis.config("SET", "maxmemory", "0");
    await redis.del(...keys, "tb:ready");
  });
  after(() => redis.disconnect());

  it("leaves half of the memory free", async () => {
    const limit = 2 * ((await usedMemory()) + 10 * reply.length);
    await redis.config("SET", "maxmemory", limit);
    const stored = [];
    for (let i = 0; i < 20; i++) {
      stored.push(await store());
    }
    assert.equal(stored[0], true);
    assert.equal(stored.at(-1), false);
    assert.ok((await usedMemory()) < limit * 0.55);
    assert.equal(await cache.read(keys[0] ?? ""), reply);
    assert.equal(await cache.read(keys.at(-1) ?? ""), null);
    assert.ok((await redis.ttl(keys[0] ?? "")) > 50);
    await quota.ready();
    assert.equal(await quota.admit(randomUUID(), 1, 10, 1), 0);
  });

  it("keeps everything when Redis has no limit", async () => {
    assert.equal(await store(), true);
  });

  it("isn't ready when Redis is full, although Redis answers", async () => {
    await redis.config("SET", "maxmemory", "1kb");
    assert.equal(await redis.ping(), "PONG");
    await assert.rejects(quota.ready(), /OOM/);
  });
});
