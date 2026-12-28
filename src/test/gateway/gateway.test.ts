import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomUUID } from "node:crypto";
import { mock as nodeMock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  DescribeTimeToLiveCommand,
  DynamoDBClient,
  QueryCommand,
} from "@aws-sdk/client-dynamodb";
import {
  BatchWriteCommand,
  DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { context, propagation, trace } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-node";
import pg from "pg";
import { Redis } from "ioredis";

import { CircuitBreaker } from "../../gateway/breaker.js";
import { IdentityStore } from "../../gateway/identity.js";
import { Quota } from "../../gateway/quota.js";
import {
  loadGatewaySettings,
  type GatewaySettings,
} from "../../gateway/settings.js";
import { usageDays, UsageStore } from "../../gateway/usage.js";

import {
  call,
  eventually,
  launch,
  listen,
  local,
  mock,
  original,
  responseText,
  stop,
} from "./fixtures.js";

const metricsHeaders = { authorization: "Bearer fixture-metrics-token" };

describe("gateway with Postgres, shared Redis and DynamoDB Local", function () {
  this.timeout(15000);
  const primary = mock("primary");
  const backup = mock("backup");
  const ollamaProvider = mock("ollama", "ollama");
  const identity = new IdentityStore(local.databaseUrl);
  const table = `usage-test-${randomUUID()}`;
  const usageStore = new UsageStore(
    table,
    30,
    local.dynamoEndpoint,
    "us-east-1",
  );
  let settings: GatewaySettings;
  let a: Awaited<ReturnType<typeof launch>>;
  let b: Awaited<ReturnType<typeof launch>>;
  let tenant: string;
  let other: string;
  let key: string;
  let primaryPort: number;

  before(async () => {
    const secondIdentity = new IdentityStore(local.databaseUrl);
    const secondUsage = new UsageStore(
      table,
      30,
      local.dynamoEndpoint,
      "us-east-1",
    );
    try {
      await Promise.all([
        identity.migrate(),
        secondIdentity.migrate(),
        usageStore.initializeLocal(),
        secondUsage.initializeLocal(),
      ]);
    } finally {
      await secondIdentity.close();
      secondUsage.close();
    }
    const primaryUrl = await listen(primary.server);
    primaryPort = Number(new URL(primaryUrl).port);
    const backupUrl = await listen(backup.server);
    const ollamaUrl = await listen(ollamaProvider.server);
    settings = loadGatewaySettings({
      GATEWAY_DATABASE_URL: local.databaseUrl,
      GATEWAY_REDIS_URL: local.redisUrl,
      GATEWAY_DYNAMODB_ENDPOINT: local.dynamoEndpoint,
      GATEWAY_USAGE_TABLE: table,
      GATEWAY_METRICS_TOKEN: "fixture-metrics-token",
      GATEWAY_CACHE_TTL_SECONDS: "30",
      GATEWAY_BREAKER_THRESHOLD: "1",
      GATEWAY_BREAKER_COOLDOWN_MS: "325",
      GATEWAY_ROUTES_JSON: JSON.stringify({
        providers: {
          primary: {
            url: primaryUrl,
            apiKeyEnv: "MOCK_KEY",
            timeoutMs: 180,
            streamUsage: true,
          },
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
    await Promise.all(
      [a, b].map(({ base }) =>
        eventually(
          () => fetch(base + "/readyz"),
          (r) => r.ok,
        ),
      ),
    );
    tenant = await identity.createTenant(randomUUID());
    other = await identity.createTenant(randomUUID());
    key = (await identity.issueKey(tenant, ["demo"], 5000, 300_000)).secret;
  });

  after(async () => {
    await Promise.allSettled([
      a?.close(),
      b?.close(),
      stop(primary.server),
      stop(backup.server),
      stop(ollamaProvider.server),
    ]);
    await identity.close();
    usageStore.close();
  });

  it("enables expiry on the local usage table after concurrent initialization", async () => {
    const client = new DynamoDBClient({
      endpoint: local.dynamoEndpoint,
      region: "us-east-1",
      credentials: { accessKeyId: "local", secretAccessKey: "local" },
    });
    try {
      const result = await client.send(
        new DescribeTimeToLiveCommand({ TableName: table }),
      );
      assert.equal(result.TimeToLiveDescription?.TimeToLiveStatus, "ENABLED");
      assert.equal(result.TimeToLiveDescription?.AttributeName, "expiresAt");
    } finally {
      client.destroy();
    }
  });

  it("filters model listing and rejects leaked hashes and revoked keys across replicas", async () => {
    const disposable = await identity.issueKey(tenant, ["demo"], 100, 20000);
    const db = new pg.Pool({ connectionString: local.databaseUrl });
    try {
      const row = (
        await db.query("SELECT * FROM api_keys WHERE id = $1", [disposable.id])
      ).rows[0];
      assert.equal(row.digest.length, 32);
      assert.equal(JSON.stringify(row).includes(disposable.secret), false);
      for (const leaked of [
        row.digest.toString("hex"),
        "tbk_" + row.digest.toString("base64url"),
        disposable.id,
      ]) {
        assert.equal((await call(a.base, leaked)).status, 401);
      }
      const list = await fetch(a.base + "/v1/models", {
        headers: { "x-api-key": disposable.secret },
      });
      assert.deepEqual(
        (await list.json()).data.map((m: { id: string }) => m.id),
        ["demo"],
      );
      assert.equal(
        (
          await call(a.base, disposable.secret, {
            ...original,
            model: "hidden",
          })
        ).status,
        403,
      );
      assert.equal(
        await responseText(await call(a.base, disposable.secret)),
        "primary",
      );
      assert.equal(primary.state.auth, "Bearer provider-local-test-key");
      assert.equal(primary.state.lastBody["model"], "physical");
      const revocations = await Promise.all(
        Array.from({ length: 8 }, () => identity.revokeKey(disposable.id)),
      );
      assert.equal(revocations.filter(Boolean).length, 1);
      assert.equal((await call(b.base, disposable.secret)).status, 401);
    } finally {
      await db.end();
    }
  });

  it("authenticates keys issued by the operator CLI and observes revocation across replicas", async () => {
    const executable = fileURLToPath(
      new URL("../../gateway/admin.js", import.meta.url),
    );
    const exec = promisify(execFile);
    const admin = async (...args: string[]) =>
      (
        await exec(
          "/usr/bin/env",
          [
            "-i",
            "DOTENV_CONFIG_PATH=/dev/null",
            `NODE_V8_COVERAGE=${process.env["NODE_V8_COVERAGE"] ?? ""}`,
            `GATEWAY_DATABASE_URL=${local.databaseUrl}`,
            `GATEWAY_DYNAMODB_ENDPOINT=${local.dynamoEndpoint}`,
            `GATEWAY_USAGE_TABLE=${table}`,
            process.execPath,
            executable,
            ...args,
          ],
          { timeout: 5000 },
        )
      ).stdout;

    await admin("migrate");
    const created = JSON.parse(
      await admin("create-tenant", `operator-${randomUUID()}`),
    );
    const issued = JSON.parse(
      await admin("issue-key", created.id, "demo,unrouted", "10", "800"),
    );
    assert.match(issued.secret, /^tbk_[\w-]{43}$/);
    const models = await fetch(a.base + "/v1/models", {
      headers: { "x-api-key": issued.secret },
    });
    assert.equal(models.status, 200);
    assert.deepEqual(
      (await models.json()).data.map((model: { id: string }) => model.id),
      ["demo"],
    );
    await admin("revoke-key", issued.id);
    assert.equal((await call(b.base, issued.secret)).status, 401);
    await assert.rejects(admin("revoke-key", issued.id), { code: 1 });
  });

  it("rejects explicit null completion limits and choice counts before admission", async () => {
    const token = (await identity.issueKey(tenant, ["demo"], 1, 100_000))
      .secret;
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

  it("lowers a completion limit that is too high", async () => {
    const max = settings.maxCompletionTokens;
    const high = { max_tokens: max + 1 };
    const requests = [
      ["/v1/chat/completions", { ...original, ...high }, "max_tokens"],
      ["/v1/messages", { ...original, ...high }, "max_completion_tokens"],
      [
        "/v1/chat/completions",
        { ...original, max_completion_tokens: 32_000 },
        "max_completion_tokens",
      ],
    ] as const;
    for (const [path, body, field] of requests) {
      const response = await call(a.base, key, body, path);
      assert.equal(response.status, 200, await response.text());
      assert.equal(primary.state.lastBody[field], max);
    }

    const { secret } = await identity.issueKey(tenant, ["ollama-demo"], 9, 1e6);
    const ollama = { ...original, model: "ollama-demo" };
    const body = { ...ollama, stream: false, options: { num_predict: 32_000 } };
    assert.equal((await call(a.base, secret, body, "/api/chat")).status, 200);
    const options = ollamaProvider.state.lastBody["options"];
    assert.deepEqual(options, { num_predict: max });
  });

  it("enforces one request bucket across independent gateways under concurrent load", async () => {
    const shared = (await identity.issueKey(tenant, ["demo"], 5, 1_000_000))
      .secret;
    const calls = primary.state.calls;
    const results = await Promise.all(
      Array.from({ length: 28 }, (_, i) =>
        call(i % 2 ? a.base : b.base, shared),
      ),
    );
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
      assert.ok((await quota.admit(id, 2, 2000, 1500)) > 0);
      assert.equal(await quota.admit(id, 2, 2000, 0), 0);
      assert.ok((await quota.admit(id, 2, 2000, 0)) > 0);
      const tokenKey = (await identity.issueKey(tenant, ["demo"], 100, 850))
        .secret;
      const large = {
        ...original,
        messages: [{ role: "user", content: "x".repeat(350) }],
        max_tokens: 100,
      };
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
    const isolated = await launch({
      ...settings,
      redisUrl: unavailable.replace("http:", "redis:"),
    });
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
    const firstKey = (await identity.issueKey(tenantId, ["demo"], 200, 100000))
      .secret;
    const secondKey = (await identity.issueKey(tenantId, ["demo"], 200, 100000))
      .secret;
    const otherKey = (await identity.issueKey(other, ["demo"], 200, 100000))
      .secret;
    const body = { ...original, temperature: 0, max_tokens: 16 };
    const calls = primary.state.calls;
    assert.equal(
      await responseText(await call(a.base, firstKey, body)),
      "primary",
    );
    assert.equal(
      await responseText(await call(b.base, secondKey, body)),
      "primary",
    );
    assert.equal(primary.state.calls - calls, 1);
    assert.equal(
      await responseText(await call(b.base, otherKey, body)),
      "primary",
    );
    assert.equal(
      await responseText(
        await call(a.base, firstKey, { ...body, temperature: 0.1 }),
      ),
      "primary",
    );
    assert.equal(primary.state.calls - calls, 3);

    const fetchUsage = async (secret: string, foreignTenant: string) => {
      const response = await fetch(
        a.base + "/v1/usage?tenant_id=" + foreignTenant,
        { headers: { "x-api-key": secret } },
      );
      assert.equal(response.status, 200);
      return response.json();
    };
    const rollup = await eventually(
      () => fetchUsage(firstKey, other),
      (data) => data.data[0].requests === 3,
    );
    assert.equal(rollup.tenant_id, tenantId);
    assert.equal(rollup.data[0].prompt_tokens, 34);
    assert.equal(rollup.data[0].completion_tokens, 10);
    const foreign = await eventually(
      () => fetchUsage(otherKey, tenantId),
      (data) => data.data[0].requests === 1,
    );
    assert.equal(foreign.tenant_id, other);
    assert.equal(foreign.data[0].completion_tokens, 5);
    const metrics = await (
      await fetch(b.base + "/metrics", { headers: metricsHeaders })
    ).text();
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
    const metrics = async () =>
      (await fetch(a.base + "/metrics", { headers: metricsHeaders })).text();
    assert.match(
      await metrics(),
      /toolbridge_gateway_breaker_state\{provider="primary"\} 1/,
    );
    await stop(primary.server);
    await delay(360);
    assert.equal(await responseText(await call(a.base, key)), "backup");
    assert.equal(primary.state.calls, calls + 1);
    assert.match(
      await metrics(),
      /toolbridge_gateway_breaker_state\{provider="primary"\} 1/,
    );
    assert.equal(await responseText(await call(a.base, key)), "backup");
    primary.state.mode = "healthy";
    await listen(primary.server, primaryPort);
    await delay(360);
    assert.equal(await responseText(await call(a.base, key)), "primary");
    assert.match(
      await metrics(),
      /toolbridge_gateway_breaker_state\{provider="primary"\} 0/,
    );
  });

  it("preserves native and cross-format tool calls and records measured stream tokens", async () => {
    const toolkit = [
      {
        type: "function",
        function: {
          name: "weather",
          description: "Weather",
          parameters: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          },
        },
      },
    ];
    const body = {
      ...original,
      messages: [{ role: "user", content: "weather" }],
      tools: toolkit,
    };
    const response = await call(a.base, key, body);
    assert.equal(response.status, 200);
    const openai = await response.json();
    assert.equal(
      openai.choices[0].message.tool_calls[0].function.name,
      "weather",
    );
    const ollama = await call(
      a.base,
      key,
      { ...body, stream: false },
      "/api/chat",
    );
    assert.equal(ollama.status, 200);
    assert.equal(
      (await ollama.json()).message.tool_calls[0].function.name,
      "weather",
    );

    const streamTenant = await identity.createTenant(randomUUID());
    const streamKey = (
      await identity.issueKey(streamTenant, ["demo"], 200, 100000)
    ).secret;
    const stream = await call(a.base, streamKey, {
      ...body,
      stream: true,
      temperature: 0,
    });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/);
    const text = await stream.text();
    assert.match(text, /tool_calls/);
    assert.match(text, /\[DONE\]/);
    assert.doesNotMatch(text, /upstream_error/);
    assert.equal(
      (primary.state.lastBody["stream_options"] as { include_usage: boolean })
        .include_usage,
      true,
    );
    const rows = await eventually(
      () => usageStore.daily(streamTenant, usageDays(undefined, undefined)),
      (r) => r[0]?.requests === 1,
    );
    assert.equal(rows[0]?.prompt_tokens, 17);
    assert.equal(rows[0]?.completion_tokens, 5);
  });

  it("keeps parallel calls and their results together", async () => {
    const cities = ["Oslo", "Rome", "Lima"];
    const inputs = cities.map((city) => ({ city }));
    const written = cities.map(
      (city) => `<weather><city>${city}</city></weather>`,
    );
    primary.state.reply = `<toolbridge_calls>${written.join("")}</toolbridge_calls>`;
    const parameters = {
      type: "object",
      properties: { city: { type: "string" } },
    };
    const tools = [
      { type: "function", function: { name: "weather", parameters } },
    ];
    // Enough messages for a reminder about the tools.
    const messages: object[] = Array.from({ length: 11 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: `message ${i}`,
    }));
    try {
      const first = await call(a.base, key, { model: "demo", messages, tools });
      const { message } = (await first.json()).choices[0];
      const calls = message.tool_calls as Array<{
        id: string;
        function: { arguments: string };
      }>;
      assert.deepEqual(
        calls.map((item) => JSON.parse(item.function.arguments)),
        inputs,
      );
      const results = calls.map(({ id }, i) => ({
        role: "tool",
        tool_call_id: id,
        content: `result ${i}`,
      }));
      const next = {
        model: "demo",
        messages: [...messages, message, ...results],
        tools,
      };
      for (const stream of [false, true]) {
        const reply = await call(a.base, key, { ...next, stream });
        assert.equal(reply.status, 200);
        assert.match(await reply.text(), /Oslo[\s\S]*Rome[\s\S]*Lima/);
        const sent = primary.state.lastBody;
        assert.equal(sent["tools"], undefined);
        const last = (sent["messages"] as Array<Record<string, string>>).slice(
          -3,
        );
        assert.deepEqual(
          last.map(({ role }) => role),
          ["assistant", "system", "user"],
        );
        assert.deepEqual(last[2]?.["content"]?.match(/result \d/g), [
          "result 0",
          "result 1",
          "result 2",
        ]);
      }
    } finally {
      primary.state.reply = undefined;
    }
  });

  it("serves Anthropic Messages with x-api-key auth and tool use", async () => {
    const messages = (body: object, path = "/v1/messages", apiKey = key) =>
      fetch(a.base + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
      });
    const body = {
      model: "demo",
      max_tokens: 50,
      tools: [
        {
          name: "weather",
          input_schema: {
            type: "object",
            properties: { city: { type: "string" } },
          },
        },
      ],
      messages: [{ role: "user", content: "weather" }],
    };
    const reply = await messages(body);
    assert.equal(reply.status, 200);
    const message = await reply.json();
    assert.equal(message.type, "message");
    assert.equal(message.stop_reason, "tool_use");
    assert.deepEqual(message.content.at(-1).input, { city: "Paris" });

    const stream = await messages({ ...body, stream: true });
    assert.equal(stream.status, 200);
    const text = await stream.text();
    assert.match(text, /event: content_block_start/);
    assert.match(text, /"type":"tool_use"/);
    assert.match(text, /event: message_stop/);

    const denied = await messages({ ...body, model: "hidden" });
    assert.equal(denied.status, 403);
    const error = await denied.json();
    assert.equal(error.type, "error");
    assert.equal(error.error.type, "permission_error");

    for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
      const rejected = await messages(body, path, "wrong");
      assert.equal(rejected.status, 401);
      const { type, error: reason } = await rejected.json();
      assert.equal(type, "error");
      assert.equal(reason.type, "authentication_error");
    }

    const count = await messages(body, "/v1/messages/count_tokens");
    assert.equal(count.status, 200);
    assert.equal(typeof (await count.json()).input_tokens, "number");
  });

  it("sends an error event when the providers fail after the first ping", async () => {
    const isolated = await launch({ ...settings, breakerThreshold: 10 });
    try {
      await eventually(
        () => fetch(isolated.base + "/readyz"),
        (r) => r.ok,
      );
      nodeMock.timers.enable({ apis: ["setInterval"] });
      primary.state.mode = "hang";
      backup.state.mode = "hang";
      const calls = primary.state.calls;
      const pending = call(
        isolated.base,
        key,
        { ...original, max_tokens: 50, stream: true },
        "/v1/messages",
      );
      await eventually(
        async () => primary.state.calls,
        (now) => now > calls,
      );
      nodeMock.timers.tick(10_000);
      const reply = await pending;
      assert.equal(reply.status, 200);
      const text = await reply.text();
      assert.match(text, /event: ping/);
      assert.match(text, /event: error\ndata: .*"message":".*[Pp]rovider/);
    } finally {
      nodeMock.timers.reset();
      primary.state.mode = "healthy";
      backup.state.mode = "healthy";
      await isolated.close();
    }
  });

  it("serves the Responses API through the same policy and accounting", async () => {
    const tools = [
      {
        type: "function",
        name: "weather",
        parameters: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      },
    ];
    const body = { model: "demo", input: "weather", tools };
    const response = await call(a.base, key, body, "/v1/responses");
    assert.equal(response.status, 200);
    const json = await response.json();
    assert.equal(json.object, "response");
    assert.equal(
      json.output.find(
        (item: { type: string }) => item.type === "function_call",
      )?.name,
      "weather",
    );

    const denied = await call(
      a.base,
      key,
      { ...body, model: "hidden" },
      "/v1/responses",
    );
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.type, "invalid_request_error");

    const streamTenant = await identity.createTenant(randomUUID());
    const streamKey = (
      await identity.issueKey(streamTenant, ["demo"], 200, 100000)
    ).secret;
    const stream = await call(
      a.base,
      streamKey,
      { ...body, stream: true },
      "/v1/responses",
    );
    assert.equal(stream.status, 200);
    const text = await stream.text();
    assert.match(text, /^event: response\.created/);
    assert.match(text, /"type":"function_call"/);
    assert.match(text, /event: response\.completed/);
    const rows = await eventually(
      () => usageStore.daily(streamTenant, usageDays(undefined, undefined)),
      (r) => r[0]?.requests === 1,
    );
    assert.equal(rows[0]?.prompt_tokens, 17);
  });

  it("routes to an Ollama backend with an enforced completion bound and converts its NDJSON", async () => {
    const token = (
      await identity.issueKey(tenant, ["ollama-demo"], 200, 100000)
    ).secret;
    const body = {
      ...original,
      model: "ollama-demo",
      max_completion_tokens: 18,
    };
    assert.equal(
      await responseText(await call(b.base, token, body)),
      "ollama primary",
    );
    assert.deepEqual(ollamaProvider.state.lastBody["options"], {
      num_predict: 18,
    });
    const streamed = await call(b.base, token, { ...body, stream: true });
    const text = await streamed.text();
    assert.equal(streamed.status, 200);
    assert.match(text, /ollama primary/);
    assert.match(text, /\[DONE\]/);
    assert.doesNotMatch(text, /upstream_error/);
  });

  it("refuses a custom tool from an Ollama client before calling the provider", async () => {
    const token = (
      await identity.issueKey(tenant, ["ollama-demo"], 100, 100_000)
    ).secret;
    const calls = ollamaProvider.state.calls;
    const response = await call(
      a.base,
      token,
      {
        ...original,
        model: "ollama-demo",
        stream: true,
        tools: [{ type: "custom", custom: { name: "patch" } }],
      },
      "/api/chat",
    );
    assert.equal(response.status, 400);
    assert.match(
      await response.text(),
      /only supported on the OpenAI endpoints/,
    );
    assert.equal(ollamaProvider.state.calls, calls);
  });

  it("filters expired usage and deduplicates retries of the same event", async () => {
    const tenantId = randomUUID();
    const event = {
      requestId: randomUUID(),
      tenantId,
      startedAt: new Date().toISOString(),
      provider: "primary",
      status: 200,
      latencyMs: 1,
      promptTokens: 7,
      completionTokens: 4,
    };
    const expired = new Date(Date.now() - 31 * 86400000).toISOString();
    await usageStore.record({ ...event, startedAt: expired });
    await Promise.all(
      Array.from({ length: 12 }, () => usageStore.record(event)),
    );
    const rows = await usageStore.daily(tenantId, [
      expired.slice(0, 10),
      event.startedAt.slice(0, 10),
    ]);
    assert.equal(rows[0]?.requests, 0);
    assert.equal(rows[1]?.requests, 1);
    assert.equal(rows[1]?.prompt_tokens, 7);
  });

  it("rejects malformed, oversized and out-of-policy requests without spending quota", async () => {
    const single = (
      await identity.issueKey(tenant, ["demo", "unrouted"], 1, 100_000)
    ).secret;
    const calls = primary.state.calls;
    const raw = (body: string) =>
      fetch(a.base + "/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": single },
        body,
      });
    const malformed = await raw('{"model":"demo","messages":[');
    assert.equal(malformed.status, 400);
    assert.deepEqual((await malformed.json()).error, {
      message: "Invalid request body",
      type: "invalid_request_error",
    });
    assert.equal(
      (
        await raw(
          JSON.stringify({ ...original, extra: "a".repeat(2 * 1024 * 1024) }),
        )
      ).status,
      413,
    );
    for (const payload of [
      { ...original, stream: "false" },
      { ...original, messages: [] },
      { ...original, messages: [null] },
      { ...original, messages: [{}] },
      { ...original, messages: ["hello"] },
      { ...original, max_tokens: 0 },
      { ...original, max_tokens: 1.5 },
      { ...original, max_tokens: "16" },
      { ...original, max_tokens: 1, max_completion_tokens: 1 },
      { ...original, n: 9 },
    ]) {
      assert.equal(
        (await call(a.base, single, payload)).status,
        400,
        JSON.stringify(payload),
      );
    }
    assert.equal(
      (await call(a.base, single, { model: "demo", prompt: {} }, "/api/chat"))
        .status,
      400,
    );
    assert.equal(
      (
        await call(
          a.base,
          single,
          { ...original, messages: { role: "user" } },
          "/api/chat",
        )
      ).status,
      400,
    );
    assert.equal(
      (await call(a.base, single, { ...original, model: "hidden" })).status,
      403,
    );
    assert.equal(
      (await call(a.base, single, { ...original, model: "unrouted" })).status,
      404,
    );
    assert.equal(
      (await call(a.base, single, original, "/v1/embeddings")).status,
      404,
    );
    assert.equal(primary.state.calls, calls);
    assert.equal(
      await responseText(
        await call(b.base, single, {
          ...original,
          max_completion_tokens: settings.maxCompletionTokens,
          n: 8,
        }),
      ),
      "primary",
    );
    assert.equal(
      primary.state.lastBody["max_completion_tokens"],
      settings.maxCompletionTokens,
    );
    assert.equal(primary.state.lastBody["max_tokens"], undefined);
    assert.equal(primary.state.lastBody["n"], 8);
  });

  it("passes on known fields only", async () => {
    const known = { temperature: 0.5, top_k: 3, reasoning: { effort: "low" } };
    const response = await call(a.base, key, {
      ...original,
      ...known,
      models: ["hidden"],
      route: "fallback",
      provider: { order: ["other"] },
      store: true,
    });
    assert.equal(await responseText(response), "primary");
    assert.deepEqual(primary.state.lastBody, {
      ...known,
      messages: original.messages,
      model: "physical",
      stream: false,
      max_tokens: 4096,
    });
  });

  it("requires the metrics token", async () => {
    const url = a.base + "/metrics";
    assert.equal((await fetch(url)).status, 401);
    assert.equal(
      (await fetch(url, { headers: { authorization: `Bearer ${key}` } }))
        .status,
      401,
    );
    assert.equal((await fetch(url, { headers: metricsHeaders })).status, 200);

    const disabled = await launch({ ...settings, metricsToken: undefined });
    try {
      assert.equal(
        (await fetch(disabled.base + "/metrics", { headers: metricsHeaders }))
          .status,
        404,
      );
    } finally {
      await disabled.close();
    }
  });

  it("lists models before and after quota exhaustion", async () => {
    const issued = await identity.issueKey(tenant, ["demo"], 1, 100_000);
    const list = () =>
      fetch(a.base + "/v1/models", { headers: { "x-api-key": issued.secret } });
    assert.equal((await list()).status, 200);
    assert.equal((await call(b.base, issued.secret)).status, 200);
    assert.equal((await list()).status, 200);
  });

  it("returns an OpenAI rate limit error", async () => {
    const issued = await identity.issueKey(tenant, ["demo"], 1, 100_000);
    assert.equal((await call(a.base, issued.secret)).status, 200);
    const rejected = await call(b.base, issued.secret);
    assert.equal(rejected.status, 429);
    assert.ok(Number(rejected.headers.get("retry-after")) > 0);
    assert.deepEqual((await rejected.json()).error, {
      message: "Rate limit exceeded",
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
    });
  });

  it("charges usage and cache hits across replicas", async () => {
    const tenantId = await identity.createTenant(randomUUID());
    const single = (await identity.issueKey(tenantId, ["demo"], 2, 100_000))
      .secret;
    const sibling = (await identity.issueKey(tenantId, ["demo"], 1, 100_000))
      .secret;
    const get = (base: string, path: string) =>
      fetch(base + path, { headers: { "x-api-key": single } });
    assert.equal(
      (await fetch(a.base + "/v1/usage?tenant_id=" + tenantId)).status,
      401,
    );
    assert.equal(
      (await get(a.base, "/v1/usage?from=2026-01-01&from=2026-01-01")).status,
      400,
    );
    const body = { ...original, temperature: 0, max_tokens: 1 };
    assert.equal(
      await responseText(await call(a.base, sibling, body)),
      "primary",
    );
    const calls = primary.state.calls;
    assert.equal((await get(a.base, "/v1/models")).status, 200);
    assert.equal((await get(b.base, "/v1/usage")).status, 200);
    assert.equal(
      await responseText(await call(a.base, single, body)),
      "primary",
    );
    assert.equal((await call(b.base, single, body)).status, 429);
    assert.equal(primary.state.calls, calls);
  });

  it("applies provider-reported overage to the next admission on another replica", async () => {
    const tenantId = await identity.createTenant(randomUUID());
    const { id, secret } = await identity.issueKey(
      tenantId,
      ["demo"],
      100,
      400,
    );
    const redis = new Redis(local.redisUrl);
    try {
      primary.state.promptTokens = 1000;
      const body = {
        ...original,
        messages: [{ role: "user", content: "雪🌊" }],
        max_tokens: 1,
      };
      const admitted = await call(a.base, secret, body);
      assert.match(
        admitted.headers.get("server-timing") ?? "",
        /^auth;dur=[\d.]+, translate;dur=[\d.]+, quota;dur=[\d.]+, upstream;dur=[\d.]+$/,
      );
      assert.equal(await responseText(admitted), "primary");
      await eventually(
        async () => Number(await redis.hget(`tb:quota:${id}`, "t")),
        (tokens) => tokens < -590,
      );
      const calls = primary.state.calls;
      const rejected = await call(b.base, secret, body);
      assert.equal(rejected.status, 429);
      assert.ok(Number(rejected.headers.get("retry-after")) > 60);
      assert.equal(primary.state.calls, calls);
      const impossible = await call(b.base, secret, {
        ...body,
        max_tokens: 401,
      });
      assert.equal(impossible.status, 429);
      assert.equal(impossible.headers.get("retry-after"), "60");
      assert.match(await impossible.text(), /exceeds the key token capacity/);
    } finally {
      primary.state.promptTokens = 17;
      redis.disconnect();
    }
  });

  it("recovers from a corrupt cached response through the provider between replicas", async () => {
    const tenantId = await identity.createTenant(randomUUID());
    const token = (await identity.issueKey(tenantId, ["demo"], 100, 100_000))
      .secret;
    const redis = new Redis(local.redisUrl);
    const body = {
      ...original,
      temperature: 0,
      max_tokens: 1,
      messages: [{ role: "user", content: randomUUID() }],
    };
    try {
      const known = new Set(await redis.keys("tb:cache:v1:*"));
      assert.equal(
        await responseText(await call(a.base, token, body)),
        "primary",
      );
      const [entry, ...others] = (await redis.keys("tb:cache:v1:*")).filter(
        (name) => !known.has(name),
      );
      assert.ok(entry);
      assert.deepEqual(others, []);
      const calls = primary.state.calls;
      for (const badEntry of [
        "{invalid",
        JSON.stringify({ format: "openai", body: { choices: [] } }),
      ]) {
        await redis.set(entry, badEntry, "EX", 30);
        assert.equal(
          await responseText(await call(b.base, token, body)),
          "primary",
        );
      }
      assert.equal(
        await responseText(await call(a.base, token, body)),
        "primary",
      );
      assert.equal(primary.state.calls - calls, 2);
      assert.match(
        await (
          await fetch(b.base + "/metrics", { headers: metricsHeaders })
        ).text(),
        /toolbridge_gateway_cache_total\{outcome="error"\} 2/,
      );
    } finally {
      redis.disconnect();
    }
  });

  it("fails over once on transient provider responses and stops on a permanent rejection", async () => {
    const isolated = await launch({ ...settings, breakerThreshold: 10 });
    try {
      await eventually(
        () => fetch(isolated.base + "/readyz"),
        (r) => r.ok,
      );
      for (const mode of [408, 429, 503, "bad-json", "bad-shape"] as const) {
        primary.state.mode = mode;
        const calls = primary.state.calls;
        const fallbacks = backup.state.calls;
        assert.equal(
          await responseText(await call(isolated.base, key)),
          "backup",
          String(mode),
        );
        assert.equal(primary.state.calls - calls, 1, String(mode));
        assert.equal(backup.state.calls - fallbacks, 1, String(mode));
      }
      primary.state.mode = 422;
      const fallbacks = backup.state.calls;
      const rejected = await call(isolated.base, key);
      assert.equal(rejected.status, 422);
      assert.equal(
        (await rejected.json()).error.message,
        "Provider rejected the request",
      );
      assert.equal(backup.state.calls, fallbacks);
    } finally {
      primary.state.mode = "healthy";
      await isolated.close();
    }
  });

  it("links failover attempts to the incoming trace and strips client credentials", async () => {
    const exporter = new InMemorySpanExporter();
    const tracer = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    tracer.register();
    const isolated = await launch(settings);
    const traceId = "1234567890abcdef1234567890abcdef";
    const parent = "1234567890abcdef";
    try {
      await eventually(
        () => fetch(isolated.base + "/readyz"),
        (r) => r.ok,
      );
      primary.state.mode = 503;
      const response = await fetch(isolated.base + "/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": key,
          traceparent: `00-${traceId}-${parent}-01`,
        },
        body: JSON.stringify(original),
      });
      assert.equal(await responseText(response), "backup");
      const spans = await eventually(
        async () => exporter.getFinishedSpans(),
        (finished) => finished.length === 3,
      );
      const request = spans.find((span) => span.name === "chat");
      assert.ok(request);
      assert.equal(request.spanContext().traceId, traceId);
      assert.equal(request.parentSpanContext?.spanId, parent);
      assert.equal(
        request.attributes["toolbridge.request_id"],
        response.headers.get("x-request-id"),
      );
      for (const [id, upstream, status] of [
        ["primary", primary, 503],
        ["backup", backup, 200],
      ] as const) {
        const attempt = spans.find(
          (span) => span.attributes["toolbridge.provider"] === id,
        );
        assert.ok(attempt);
        assert.equal(
          attempt.parentSpanContext?.spanId,
          request.spanContext().spanId,
        );
        assert.equal(attempt.attributes["http.response.status_code"], status);
        assert.equal(
          upstream.state.traceparent,
          `00-${traceId}-${attempt.spanContext().spanId}-01`,
        );
        assert.equal(upstream.state.clientKey, undefined);
      }
      assert.equal(primary.state.auth, "Bearer provider-local-test-key");
      assert.equal(backup.state.auth, undefined);
    } finally {
      primary.state.mode = "healthy";
      await isolated.close();
      await tracer.shutdown();
      trace.disable();
      context.disable();
      propagation.disable();
    }
  });

  it("returns JSON 502 for a committed but empty Ollama-client stream without replaying the request", async () => {
    const isolated = await launch(settings);
    try {
      await eventually(
        () => fetch(isolated.base + "/readyz"),
        (r) => r.ok,
      );
      primary.state.mode = "empty";
      const fallbacks = backup.state.calls;
      const response = await call(
        isolated.base,
        key,
        { ...original, stream: true },
        "/api/chat",
      );
      assert.equal(response.status, 502, await response.clone().text());
      assert.match(
        response.headers.get("content-type") ?? "",
        /^application\/json\b/,
      );
      assert.match(
        (await response.json()).error.message,
        /ended before completion/,
      );
      assert.equal(backup.state.calls, fallbacks);
    } finally {
      primary.state.mode = "healthy";
      await isolated.close();
    }
  });

  it("cancels upstream I/O and records exactly one 499 when the client disconnects", async () => {
    const tenantId = await identity.createTenant(randomUUID());
    const token = (await identity.issueKey(tenantId, ["demo"], 100, 100_000))
      .secret;
    const controller = new AbortController();
    primary.state.mode = "idle";
    const closes = primary.state.closedStreams;
    const fallbacks = backup.state.calls;
    try {
      const response = await fetch(a.base + "/v1/chat/completions", {
        method: "POST",
        signal: controller.signal,
        headers: { "content-type": "application/json", "x-api-key": token },
        body: JSON.stringify({ ...original, stream: true }),
      });
      assert.ok(response.body);
      const reader = response.body.getReader();
      const { value } = await reader.read();
      assert.match(Buffer.from(value ?? []).toString(), /primary/);
      controller.abort();
      await assert.rejects(reader.read(), { name: "AbortError" });
      await eventually(
        async () => primary.state.closedStreams,
        (count) => count === closes + 1,
      );
      assert.equal(backup.state.calls, fallbacks);
      const metrics = await (
        await fetch(a.base + "/metrics", { headers: metricsHeaders })
      ).text();
      assert.match(
        metrics,
        /toolbridge_gateway_requests_total\{operation="chat",status="499"\} 1/,
      );
      assert.match(
        metrics,
        /toolbridge_gateway_breaker_state\{provider="primary"\} 0/,
      );
      const rows = await eventually(
        () => usageStore.daily(tenantId, usageDays(undefined, undefined)),
        (values) => values[0]?.requests === 1,
      );
      assert.deepEqual(rows[0], {
        day: rows[0]?.day,
        requests: 1,
        errors: 1,
        prompt_tokens: 0,
        completion_tokens: 0,
        unknown_usage: 1,
      });
    } finally {
      controller.abort();
      primary.state.mode = "healthy";
    }
  });

  it("follows DynamoDB cursors through expired rows and sums later pages", async () => {
    const tenantId = await identity.createTenant(randomUUID());
    const token = (await identity.issueKey(tenantId, ["demo"], 100, 100_000))
      .secret;
    const [day] = usageDays(undefined, undefined);
    const client = new DynamoDBClient({
      endpoint: local.dynamoEndpoint,
      region: "us-east-1",
      credentials: { accessKeyId: "local", secretAccessKey: "local" },
    });
    const pages: number[] = [];
    async function queryPage(
      req: IncomingMessage,
      res: ServerResponse,
    ): Promise<void> {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString());
      const result = await client.send(
        new QueryCommand({ ...input, Limit: 1 }),
      );
      pages.push(result.Count ?? 0);
      res.writeHead(200, { "content-type": "application/x-amz-json-1.0" });
      res.end(JSON.stringify(result));
    }
    const pager = createServer((req, res) => {
      void queryPage(req, res).catch(() => {
        res.writeHead(502).end();
      });
    });
    const isolated = await launch({
      ...settings,
      dynamoEndpoint: await listen(pager),
    });
    try {
      const headers = { "x-api-key": token };
      await eventually(
        () => fetch(isolated.base + "/v1/models", { headers }),
        (r) => r.ok,
      );
      const documents = DynamoDBDocumentClient.from(client);
      const pk = `${tenantId}#${day}`;
      const now = Math.floor(Date.now() / 1000);
      const items = [
        {
          pk,
          sk: "0-expired",
          expiresAt: now - 60,
          status: 200,
          promptTokens: 100,
          completionTokens: 100,
        },
        {
          pk,
          sk: "1-live",
          expiresAt: now + 3600,
          status: 200,
          promptTokens: 11,
          completionTokens: 4,
        },
        {
          pk,
          sk: "2-live",
          expiresAt: now + 3600,
          status: 502,
          promptTokens: 2,
          completionTokens: null,
        },
      ];
      const written = await documents.send(
        new BatchWriteCommand({
          RequestItems: {
            [table]: items.map((Item) => ({ PutRequest: { Item } })),
          },
        }),
      );
      assert.deepEqual(written.UnprocessedItems ?? {}, {});
      const response = await fetch(
        isolated.base + `/v1/usage?from=${day}&to=${day}`,
        { headers },
      );
      assert.equal(response.status, 200);
      assert.deepEqual(
        pages.slice(0, 3),
        [0, 1, 1],
        "the emulator must return an empty page before the live rows",
      );
      assert.deepEqual(await response.json(), {
        tenant_id: tenantId,
        data: [
          {
            day,
            requests: 2,
            errors: 1,
            prompt_tokens: 13,
            completion_tokens: 4,
            unknown_usage: 1,
          },
        ],
      });
    } finally {
      client.destroy();
      await isolated.close();
      await stop(pager);
    }
  });

  it("reports unhealthy readiness for unavailable identity and usage stores", async () => {
    const missingDb = new URL(local.databaseUrl);
    missingDb.pathname = "/missing-" + randomUUID();
    const missingIdentity = await launch({
      ...settings,
      databaseUrl: missingDb.toString(),
    });
    const missingUsage = await launch({
      ...settings,
      usageTable: "missing-" + randomUUID(),
    });
    try {
      for (const gateway of [missingIdentity, missingUsage]) {
        assert.equal((await fetch(gateway.base + "/healthz")).status, 200);
        assert.equal((await fetch(gateway.base + "/readyz")).status, 503);
      }
      const calls = primary.state.calls;
      const blocked = await call(missingIdentity.base, key);
      assert.equal(blocked.status, 503);
      assert.equal(
        (await blocked.json()).error.message,
        "Authentication store unavailable",
      );
      assert.equal(primary.state.calls, calls);
      const unavailable = await fetch(missingUsage.base + "/v1/usage", {
        headers: { "x-api-key": key },
      });
      assert.equal(unavailable.status, 503);
      assert.equal(
        (await unavailable.json()).error.message,
        "Usage store unavailable",
      );
      assert.equal(
        await responseText(await call(missingUsage.base, key)),
        "primary",
      );
    } finally {
      await Promise.all([missingIdentity.close(), missingUsage.close()]);
    }
  });

  it("retries a refused connection within its budget and calls the backup once", async () => {
    const refused = createServer();
    const url = await listen(refused);
    await stop(refused);
    const provider = settings.providers.get("primary");
    assert.ok(provider);
    const providers = new Map(settings.providers).set("primary", {
      ...provider,
      url,
      retries: 1,
      timeoutMs: 1000,
    });
    const isolated = await launch({ ...settings, providers });
    try {
      await eventually(
        () => fetch(isolated.base + "/readyz"),
        (r) => r.ok,
      );
      const calls = backup.state.calls;
      assert.equal(
        await responseText(await call(isolated.base, key)),
        "backup",
      );
      assert.equal(backup.state.calls - calls, 1);
      const metrics = await (
        await fetch(isolated.base + "/metrics", { headers: metricsHeaders })
      ).text();
      assert.match(
        metrics,
        /toolbridge_gateway_provider_attempts_total\{provider="primary",outcome="502"\} 2/,
      );
    } finally {
      await isolated.close();
    }
  });

  it("ends an idle Ollama-client stream with one NDJSON error and accounts for the failure", async () => {
    const tenantId = await identity.createTenant(randomUUID());
    const token = (await identity.issueKey(tenantId, ["demo"], 100, 100_000))
      .secret;
    const provider = settings.providers.get("primary");
    assert.ok(provider);
    const providers = new Map(settings.providers).set("primary", {
      ...provider,
      streamIdleMs: 300,
    });
    const isolated = await launch({ ...settings, providers });
    try {
      await eventually(
        () => fetch(isolated.base + "/readyz"),
        (r) => r.ok,
      );
      primary.state.mode = "idle";
      const attempts = backup.state.calls;
      const closed = primary.state.closedStreams;
      const response = await call(
        isolated.base,
        token,
        { ...original, stream: true },
        "/api/chat",
      );
      assert.equal(response.status, 200);
      assert.match(
        response.headers.get("content-type") ?? "",
        /^application\/x-ndjson\b/,
      );
      const rows = (await response.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(rows[0]?.message.content, "primary");
      assert.deepEqual(rows.at(-1), {
        error: "Provider stream ended before completion",
      });
      assert.equal(rows.filter((row) => row.error).length, 1);
      assert.ok(rows.every((row) => row.done !== true));
      assert.equal(backup.state.calls, attempts);
      await eventually(
        async () => primary.state.closedStreams,
        (count) => count === closed + 1,
      );
      const usage = await eventually(
        () => usageStore.daily(tenantId, usageDays(undefined, undefined)),
        (values) => values[0]?.requests === 1,
      );
      assert.equal(usage[0]?.errors, 1);
      assert.equal(usage[0]?.unknown_usage, 1);
    } finally {
      primary.state.mode = "healthy";
      await isolated.close();
    }
  });

  it("serializes token debits across Redis clients and caps refills after idle time", async () => {
    const redis = new Redis(local.redisUrl);
    const replica = new Redis(local.redisUrl);
    try {
      const quota = new Quota(redis);
      const otherQuota = new Quota(replica);
      const id = randomUUID();
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          (i % 2 ? quota : otherQuota).admit(id, 100, 5000, 1000),
        ),
      );
      assert.equal(results.filter((result) => result === 0).length, 5);
      const [seconds, micros] = await redis.time();
      const past =
        Number(seconds) * 1000 + Math.floor(Number(micros) / 1000) - 180_000;
      await redis.hset(`tb:quota:${id}`, "ms", past);
      assert.equal(await quota.admit(id, 100, 5000, 5000), 0);
      assert.ok((await quota.admit(id, 100, 5000, 1000)) > 0);
    } finally {
      redis.disconnect();
      replica.disconnect();
    }
  });

  for (const mode of ["disconnect", "eof", "unfinished-terminal"] as const) {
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
        assert.match(
          await (
            await fetch(a.base + "/metrics", { headers: metricsHeaders })
          ).text(),
          /toolbridge_gateway_requests_total\{operation="chat",status="502"\}/,
        );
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
    const breaker = new CircuitBreaker(
      1,
      100,
      (state) => states.push(state),
      () => clock,
    );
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
    assert.deepEqual(usageDays("2024-02-28", "2024-03-01"), [
      "2024-02-28",
      "2024-02-29",
      "2024-03-01",
    ]);
    assert.throws(() => usageDays("2025-02-29", "2025-03-01"), RangeError);
    assert.throws(() => usageDays("2025-01-01", "2025-02-01"), RangeError);
  });
});
