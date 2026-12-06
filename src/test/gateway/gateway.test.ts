import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import pg from "pg";
import { Redis } from "ioredis";

import { createGateway } from "../../gateway/app.js";
import { CircuitBreaker } from "../../gateway/breaker.js";
import { IdentityStore } from "../../gateway/identity.js";
import { Quota } from "../../gateway/quota.js";
import { loadGatewaySettings, type GatewaySettings } from "../../gateway/settings.js";
import { usageDays, UsageStore } from "../../gateway/usage.js";

import type { AddressInfo } from "node:net";

const local = {
  databaseUrl: process.env["GATEWAY_TEST_DATABASE_URL"] ?? "postgres://toolbridge:local-dev@127.0.0.1:57432/toolbridge",
  redisUrl: process.env["GATEWAY_TEST_REDIS_URL"] ?? "redis://127.0.0.1:56379",
  dynamoEndpoint: process.env["GATEWAY_TEST_DDB_ENDPOINT"] ?? "http://127.0.0.1:58000",
};
const original = { model: "demo", messages: [{ role: "user", content: "hello" }] };

async function listen(server: Server, port = 0): Promise<string> {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function stop(server: Server): Promise<void> {
  if (!server.listening) return;
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

async function eventually<T>(operation: () => Promise<T>, accepts: (result: T) => boolean): Promise<T> {
  for (let i = 0; i < 80; i++) {
    const value = await operation();
    if (accepts(value)) return value;
    await delay(30);
  }
  throw new Error("Condition did not become true");
}

type Mode = "healthy" | "hang" | "disconnect" | "eof" | "empty";
function ollamaReply(res: import("node:http").ServerResponse, body: Record<string, unknown>): void {
  const message = { role: "assistant", content: "ollama primary" };
  const terminal = {
    model: body["model"], created_at: "2026-01-01T00:00:00Z", done: true, done_reason: "stop",
    message, prompt_eval_count: 17, eval_count: 5,
  };
  if (body["stream"] !== true) {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(terminal));
    return;
  }
  res.setHeader("Content-Type", "application/x-ndjson");
  res.write(JSON.stringify({ ...terminal, done: false, prompt_eval_count: undefined, eval_count: undefined }) + "\n");
  res.end(JSON.stringify({ ...terminal, message: { ...message, content: "" } }) + "\n");
}

function mock(name: string, format = "openai") {
  const state = { calls: 0, mode: "healthy" as Mode, lastBody: {} as Record<string, unknown>, auth: undefined as string | undefined };
  const server = createServer((req, res) => {
    let data = "";
    req.setEncoding("utf8").on("data", (chunk) => { data += chunk; });
    req.on("end", () => {
      state.calls++;
      state.auth = req.headers.authorization;
      state.lastBody = JSON.parse(data);
      if (state.mode === "hang") return;
      if (format === "ollama") { ollamaReply(res, state.lastBody); return; }
      const usage = { prompt_tokens: 17, completion_tokens: 5, total_tokens: 22 };
      const id = "chatcmpl-test";
      const model = state.lastBody["model"];
      const content = state.lastBody["tools"] || data.includes("weather")
        ? '<toolbridge_calls><weather><city>Paris</city></weather></toolbridge_calls>'
        : name;
      res.setHeader("Content-Type", "application/json");
      if (state.lastBody["stream"] !== true) {
        res.end(JSON.stringify({
          id, model, object: "chat.completion", created: 1, usage,
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        }));
        return;
      }
      res.setHeader("Content-Type", "text/event-stream");
      const frame = (choices: unknown[], reported?: typeof usage) => `data: ${JSON.stringify({
        id, model, object: "chat.completion.chunk", created: 1, choices, usage: reported,
      })}\n\n`;
      if (state.mode === "empty") { res.end(); return; }
      res.write(frame([{ index: 0, delta: { role: "assistant", content }, finish_reason: null }]));
      const mode = state.mode;
      setTimeout(() => {
        if (mode === "disconnect") { res.destroy(); return; }
        if (mode === "eof") { res.end(); return; }
        res.end(frame([{ index: 0, delta: {}, finish_reason: "stop" }]) + frame([], usage) + "data: [DONE]\n\n");
      }, 40);
    });
  });
  return { server, state };
}

async function launch(settings: GatewaySettings) {
  const gateway = createGateway(settings);
  const server = createServer(gateway.app);
  const base = await listen(server);
  return {
    base,
    async close() {
      await stop(server);
      await gateway.close();
    },
  };
}

function call(base: string, key: string, body: object = original, path = "/v1/chat/completions"): Promise<Response> {
  return fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", "authorization": `Bearer ${key}` },
    body: JSON.stringify(body),
  });
}

async function responseText(response: Response): Promise<string> {
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json();
  return body.choices[0].message.content;
}

describe("gateway with Postgres, shared Redis and DynamoDB Local", function () {
  this.timeout(15000);
  const primary = mock("primary");
  const backup = mock("backup");
  const ollamaProvider = mock("ollama", "ollama");
  const identity = new IdentityStore(local.databaseUrl);
  const table = `usage-test-${randomUUID()}`;
  const usageStore = new UsageStore(table, 30, local.dynamoEndpoint, "us-east-1");
  let settings: GatewaySettings;
  let a: Awaited<ReturnType<typeof launch>>;
  let b: Awaited<ReturnType<typeof launch>>;
  let tenant: string;
  let other: string;
  let key: string;
  let primaryPort: number;

  before(async () => {
    await identity.migrate();
    await usageStore.initializeLocal();
    const primaryUrl = await listen(primary.server);
    primaryPort = Number(new URL(primaryUrl).port);
    const backupUrl = await listen(backup.server);
    const ollamaUrl = await listen(ollamaProvider.server);
    settings = loadGatewaySettings({
      GATEWAY_DATABASE_URL: local.databaseUrl,
      GATEWAY_REDIS_URL: local.redisUrl,
      GATEWAY_DYNAMODB_ENDPOINT: local.dynamoEndpoint,
      GATEWAY_USAGE_TABLE: table,
      GATEWAY_CACHE_TTL_SECONDS: "30",
      GATEWAY_BREAKER_THRESHOLD: "1",
      GATEWAY_BREAKER_COOLDOWN_MS: "325",
      GATEWAY_ROUTES_JSON: JSON.stringify({
        providers: {
          primary: { url: primaryUrl, apiKeyEnv: "MOCK_KEY", timeoutMs: 180, streamUsage: true },
          backup: { url: backupUrl, timeoutMs: 300, streamUsage: true },
          ollama: { url: ollamaUrl, timeoutMs: 300, format: "ollama" },
        },
        models: {
          demo: [{ provider: "primary", model: "physical" }, "backup"],
          hidden: ["backup"],
          "ollama-demo": ["ollama"],
        },
      }),
      MOCK_KEY: "provider-local-test-key",
    });
    [a, b] = await Promise.all([launch(settings), launch(settings)]);
    await Promise.all([a, b].map(({ base }) => eventually(() => fetch(base + "/readyz"), (r) => r.ok)));
    tenant = await identity.createTenant(randomUUID());
    other = await identity.createTenant(randomUUID());
    key = (await identity.issueKey(tenant, ["demo"], 5000, 300_000)).secret;
  });

  after(async () => {
    await Promise.allSettled([a?.close(), b?.close(), stop(primary.server), stop(backup.server), stop(ollamaProvider.server)]);
    await identity.close();
    usageStore.close();
  });

  it("filters model listing and rejects leaked hashes and revoked keys across replicas", async () => {
    const disposable = await identity.issueKey(tenant, ["demo"], 100, 20000);
    const db = new pg.Pool({ connectionString: local.databaseUrl });
    try {
      const row = (await db.query("SELECT * FROM api_keys WHERE id = $1", [disposable.id])).rows[0];
      assert.equal(row.digest.length, 32);
      assert.equal(JSON.stringify(row).includes(disposable.secret), false);
      for (const leaked of [row.digest.toString("hex"), "tbk_" + row.digest.toString("base64url"), disposable.id]) {
        assert.equal((await call(a.base, leaked)).status, 401);
      }
      const list = await fetch(a.base + "/v1/models", { headers: { "x-api-key": disposable.secret } });
      assert.deepEqual((await list.json()).data.map((m: { id: string }) => m.id), ["demo"]);
      assert.equal((await call(a.base, disposable.secret, { ...original, model: "hidden" })).status, 403);
      assert.equal(await responseText(await call(a.base, disposable.secret)), "primary");
      assert.equal(primary.state.auth, "Bearer provider-local-test-key");
      assert.equal(primary.state.lastBody["model"], "physical");
      assert.equal(await identity.revokeKey(disposable.id), true);
      assert.equal((await call(b.base, disposable.secret)).status, 401);
    } finally {
      await db.end();
    }
  });

  it("rejects explicit null completion limits and choice counts before admission", async () => {
    const token = (await identity.issueKey(tenant, ["demo"], 1, 100_000)).secret;
    const calls = primary.state.calls;
    const invalid = [
      { max_tokens: null },
      { max_completion_tokens: null },
      { options: { num_predict: null } },
      { n: null },
    ];
    for (const fields of invalid) {
      const response = await call(a.base, token, { ...original, ...fields });
      assert.equal(response.status, 400, JSON.stringify(fields));
      assert.match((await response.json()).error.message, /must be an integer/);
    }
    assert.equal(primary.state.calls, calls);
    assert.equal(await responseText(await call(b.base, token)), "primary");
  });

  it("enforces one request bucket across independent gateways under concurrent load", async () => {
    const shared = (await identity.issueKey(tenant, ["demo"], 5, 1_000_000)).secret;
    const calls = primary.state.calls;
    const results = await Promise.all(Array.from({ length: 28 }, (_, i) => call(i % 2 ? a.base : b.base, shared)));
    assert.equal(results.filter((r) => r.ok).length, 5);
    assert.equal(primary.state.calls - calls, 5);
    for (const denied of results.filter((r) => !r.ok)) {
      assert.equal(denied.status, 429);
      assert.ok(Number(denied.headers.get("retry-after")) >= 1);
    }
  });

  it("enforces the token bucket separately and preserves request quota on a token denial", async () => {
    const redis = new Redis(local.redisUrl);
    try {
      const quota = new Quota(redis);
      const id = randomUUID();
      assert.equal(await quota.admit(id, 2, 2000, 1500), 0);
      assert.ok(await quota.admit(id, 2, 2000, 1500) > 0);
      assert.equal(await quota.admit(id, 2, 2000, 0), 0);
      assert.ok(await quota.admit(id, 2, 2000, 0) > 0);
      const tokenKey = (await identity.issueKey(tenant, ["demo"], 100, 850)).secret;
      const large = { ...original, messages: [{ role: "user", content: "x".repeat(350) }], max_tokens: 100 };
      assert.equal((await call(a.base, tokenKey, large)).status, 200);
      assert.equal((await call(b.base, tokenKey, large)).status, 429);
    } finally {
      redis.disconnect();
    }
  });

  it("fails closed when Redis is unreachable", async () => {
    const closed = createServer();
    const unavailable = await listen(closed);
    await stop(closed);
    const isolated = await launch({ ...settings, redisUrl: unavailable.replace("http:", "redis:") });
    try {
      const calls = primary.state.calls;
      const response = await call(isolated.base, key);
      assert.equal(response.status, 503);
      assert.match(await response.text(), /Rate limiter unavailable/);
      assert.equal(primary.state.calls, calls);
    } finally {
      await isolated.close();
    }
  });

  it("shares exact deterministic cache entries within a tenant and keeps tenant usage private", async () => {
    const tenantId = await identity.createTenant(randomUUID());
    const firstKey = (await identity.issueKey(tenantId, ["demo"], 200, 100000)).secret;
    const secondKey = (await identity.issueKey(tenantId, ["demo"], 200, 100000)).secret;
    const otherKey = (await identity.issueKey(other, ["demo"], 200, 100000)).secret;
    const body = { ...original, temperature: 0, max_tokens: 16 };
    const calls = primary.state.calls;
    assert.equal(await responseText(await call(a.base, firstKey, body)), "primary");
    assert.equal(await responseText(await call(b.base, secondKey, body)), "primary");
    assert.equal(primary.state.calls - calls, 1);
    assert.equal(await responseText(await call(b.base, otherKey, body)), "primary");
    assert.equal(await responseText(await call(a.base, firstKey, { ...body, temperature: 0.1 })), "primary");
    assert.equal(primary.state.calls - calls, 3);

    const fetchUsage = async (secret: string) => {
      const response = await fetch(a.base + "/v1/usage?tenant_id=ignored", { headers: { "x-api-key": secret } });
      assert.equal(response.status, 200);
      return response.json();
    };
    const rollup = await eventually(() => fetchUsage(firstKey), (data) => data.data[0].requests === 3);
    assert.equal(rollup.tenant_id, tenantId);
    assert.equal(rollup.data[0].prompt_tokens, 34);
    assert.equal(rollup.data[0].completion_tokens, 10);
    const foreign = await eventually(() => fetchUsage(otherKey), (data) => data.data[0].requests === 1);
    assert.equal(foreign.tenant_id, other);
    assert.equal(foreign.data[0].completion_tokens, 5);
    const metrics = await (await fetch(b.base + "/metrics")).text();
    assert.match(metrics, /toolbridge_gateway_cache_total\{outcome="hit"\} 1/);
  });

  it("times out a hanging provider, opens the breaker, skips it, then recovers after process loss", async () => {
    primary.state.mode = "hang";
    const calls = primary.state.calls;
    const start = performance.now();
    assert.equal(await responseText(await call(a.base, key)), "backup");
    const elapsed = performance.now() - start;
    assert.ok(elapsed >= 150 && elapsed < 900, `failover took ${elapsed}ms`);
    assert.equal(primary.state.calls, calls + 1);
    const metrics = async () => (await fetch(a.base + "/metrics")).text();
    assert.match(await metrics(), /toolbridge_gateway_breaker_state\{provider="primary"\} 1/);
    await stop(primary.server);
    await delay(360);
    assert.equal(await responseText(await call(a.base, key)), "backup");
    assert.equal(primary.state.calls, calls + 1);
    assert.match(await metrics(), /toolbridge_gateway_breaker_state\{provider="primary"\} 1/);
    assert.equal(await responseText(await call(a.base, key)), "backup");
    primary.state.mode = "healthy";
    await listen(primary.server, primaryPort);
    await delay(360);
    assert.equal(await responseText(await call(a.base, key)), "primary");
    assert.match(await metrics(), /toolbridge_gateway_breaker_state\{provider="primary"\} 0/);
  });

  it("preserves native and cross-format tool calls and records measured stream tokens", async () => {
    const toolkit = [{
      type: "function", function: { name: "weather", description: "Weather",
        parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } },
    }];
    const body = { ...original, messages: [{ role: "user", content: "weather" }], tools: toolkit };
    const response = await call(a.base, key, body);
    assert.equal(response.status, 200);
    const openai = await response.json();
    assert.equal(openai.choices[0].message.tool_calls[0].function.name, "weather");
    const ollama = await call(a.base, key, { ...body, stream: false }, "/api/chat");
    assert.equal(ollama.status, 200);
    assert.equal((await ollama.json()).message.tool_calls[0].function.name, "weather");

    const streamTenant = await identity.createTenant(randomUUID());
    const streamKey = (await identity.issueKey(streamTenant, ["demo"], 200, 100000)).secret;
    const stream = await call(a.base, streamKey, { ...body, stream: true, temperature: 0 });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/);
    const text = await stream.text();
    assert.match(text, /tool_calls/);
    assert.match(text, /\[DONE\]/);
    assert.doesNotMatch(text, /upstream_error/);
    assert.equal((primary.state.lastBody["stream_options"] as { include_usage: boolean }).include_usage, true);
    const rows = await eventually(() => usageStore.daily(streamTenant, usageDays(undefined, undefined)), (r) => r[0]?.requests === 1);
    assert.equal(rows[0]?.prompt_tokens, 17);
    assert.equal(rows[0]?.completion_tokens, 5);
  });

  it("routes to an Ollama backend with an enforced completion bound and converts its NDJSON", async () => {
    const token = (await identity.issueKey(tenant, ["ollama-demo"], 200, 100000)).secret;
    const body = { ...original, model: "ollama-demo", max_completion_tokens: 18 };
    assert.equal(await responseText(await call(b.base, token, body)), "ollama primary");
    assert.deepEqual(ollamaProvider.state.lastBody["options"], { num_predict: 18 });
    const streamed = await call(b.base, token, { ...body, stream: true });
    const text = await streamed.text();
    assert.equal(streamed.status, 200);
    assert.match(text, /ollama primary/);
    assert.match(text, /\[DONE\]/);
    assert.doesNotMatch(text, /upstream_error/);
  });

  it("filters expired usage and deduplicates retries of the same event", async () => {
    const tenantId = randomUUID();
    const event = {
      requestId: randomUUID(), tenantId, startedAt: new Date().toISOString(),
      provider: "primary", status: 200, latencyMs: 1, promptTokens: 7, completionTokens: 4,
    };
    const expired = new Date(Date.now() - 31 * 86400000).toISOString();
    await usageStore.record({ ...event, startedAt: expired });
    await usageStore.record(event);
    await usageStore.record(event);
    const rows = await usageStore.daily(tenantId, [expired.slice(0, 10), event.startedAt.slice(0, 10)]);
    assert.equal(rows[0]?.requests, 0);
    assert.equal(rows[1]?.requests, 1);
    assert.equal(rows[1]?.prompt_tokens, 7);
  });

  it("returns JSON 502 for a committed but empty Ollama-client stream without replaying the request", async () => {
    const isolated = await launch(settings);
    try {
      await eventually(() => fetch(isolated.base + "/readyz"), (r) => r.ok);
      primary.state.mode = "empty";
      const fallbacks = backup.state.calls;
      const response = await call(isolated.base, key, { ...original, stream: true }, "/api/chat");
      assert.equal(response.status, 502, await response.clone().text());
      assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/);
      assert.match((await response.json()).error.message, /ended before completion/);
      assert.equal(backup.state.calls, fallbacks);
    } finally {
      primary.state.mode = "healthy";
      await isolated.close();
    }
  });

  for (const mode of ["disconnect", "eof"] as const) {
    it(`does not fail over after a stream starts (${mode})`, async () => {
      primary.state.mode = mode;
      const fallbackAttempts = backup.state.calls;
      try {
        const response = await call(a.base, key, { ...original, stream: true });
        assert.equal(response.status, 200);
        const text = await response.text();
        assert.match(text, /primary/);
        assert.match(text, /upstream_error/);
        assert.doesNotMatch(text, /\[DONE\]|backup/);
        assert.equal(backup.state.calls, fallbackAttempts);
        assert.match(await (await fetch(a.base + "/metrics")).text(), /toolbridge_gateway_requests_total\{operation="chat",status="502"\}/);
      } finally {
        primary.state.mode = "healthy";
        await delay(360);
        assert.equal(await responseText(await call(a.base, key)), "primary");
      }
    });
  }
});

describe("circuit breaker and date bounds", () => {
  it("permits exactly one probe and ignores stale in-flight outcomes", () => {
    let clock = 0;
    const states: string[] = [];
    const breaker = new CircuitBreaker(1, 100, (state) => states.push(state), () => clock);
    const stale = breaker.acquire();
    breaker.acquire()?.("failure");
    stale?.("success");
    assert.equal(breaker.acquire(), undefined);
    clock = 120;
    const probe = breaker.acquire();
    assert.ok(probe);
    assert.equal(breaker.acquire(), undefined);
    probe("success");
    assert.ok(breaker.acquire());
    assert.deepEqual(states, ["closed", "open", "half_open", "closed"]);
  });

  it("validates UTC date ranges", () => {
    assert.deepEqual(usageDays("2024-02-28", "2024-03-01"), ["2024-02-28", "2024-02-29", "2024-03-01"]);
    assert.throws(() => usageDays("2025-02-29", "2025-03-01"), RangeError);
    assert.throws(() => usageDays("2025-01-01", "2025-02-01"), RangeError);
  });
});
