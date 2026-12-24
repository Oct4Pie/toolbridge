import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import { ROOT_CONTEXT } from "@opentelemetry/api";

import { CircuitBreaker } from "../../gateway/breaker.js";
import { ProviderRouter } from "../../gateway/provider.js";
import { loadGatewaySettings } from "../../gateway/settings.js";
import { Telemetry } from "../../gateway/telemetry.js";

import { listen, stop } from "./fixtures.js";

const COOLDOWN = 50;

describe("breaker recovery during a streamed answer", () => {
  function opened(threshold: number) {
    let now = 0;
    const breaker = new CircuitBreaker(
      threshold,
      100,
      () => undefined,
      () => now,
    );
    const acquire = () => {
      const permit = breaker.acquire();
      assert.ok(permit);
      return permit;
    };
    for (let i = 0; i < threshold; i++) {
      acquire()("failure");
    }
    now = 100;
    const probe = acquire();
    assert.equal(breaker.acquire(), undefined);
    return { breaker, acquire, probe };
  }

  it("lets others in once the probe is being answered", () => {
    const { acquire, probe } = opened(3);
    probe("answering");
    acquire()("success");
    probe("answering");
    probe("success");
    acquire()("success");
  });

  it("opens again on the first failure, from the probe or another request", () => {
    for (const failing of ["probe", "other"] as const) {
      const { breaker, acquire, probe } = opened(3);
      probe("answering");
      const other = acquire();
      ({ probe, other })[failing]("failure");
      assert.equal(breaker.acquire(), undefined, failing);
    }
  });

  it("needs the usual number of failures again after a success", () => {
    const { breaker, acquire, probe } = opened(3);
    probe("answering");
    acquire()("success");
    probe("failure");
    acquire()("failure");
    acquire()("failure");
    assert.equal(breaker.acquire(), undefined);
  });

  it("stays closed if the client leaves after the answer has started", () => {
    const { acquire, probe } = opened(1);
    probe("answering");
    probe("cancelled");
    acquire()("success");
  });

  it("doesn't count an answer that has only started as a success", () => {
    const breaker = new CircuitBreaker(2, 100, () => undefined);
    breaker.acquire()?.("failure");
    const permit = breaker.acquire();
    permit?.("answering");
    permit?.("failure");
    assert.equal(breaker.acquire(), undefined);
  });
});

const parts = {
  openai: {
    type: "text/event-stream",
    comment: ": waiting\n\n",
    chunk: 'data: {"choices":[{"index":0,"delta":{"content":"a"}}]}\n\n',
    end: "data: [DONE]\n\n",
    reply: {
      choices: [{ message: { role: "assistant", content: "whole" } }],
    },
  },
  ollama: {
    type: "application/x-ndjson",
    comment: "\n",
    chunk: '{"message":{"content":"a"},"done":false}\n',
    end: '{"message":{"content":""},"done":true}\n',
    reply: { message: { role: "assistant", content: "whole" }, done: true },
  },
} as const;

for (const format of ["openai", "ollama"] as const) {
  describe(`${format} provider that recovers with a long stream`, () => {
    const part = parts[format];
    let failing = true;
    let stream: ServerResponse | undefined;
    const server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8").on("data", (data: string) => (body += data));
      req.on("end", () => {
        if (failing) {
          res.statusCode = 503;
          res.end();
        } else if (JSON.parse(body).stream) {
          res.writeHead(200, { "content-type": part.type });
          res.write(part.comment);
          stream = res;
        } else {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(part.reply));
        }
      });
    });
    let router: ProviderRouter;
    let url: string;

    before(async () => {
      url = await listen(server);
    });
    after(() => stop(server));

    const send = (streaming: boolean) =>
      router.dispatch(
        [{ provider: "p", model: "m" }],
        new Map([["p", JSON.stringify({ stream: streaming })]]),
        {
          stream: streaming,
          signal: new AbortController().signal,
          ctx: ROOT_CONTEXT,
          providerSelected: () => undefined,
          receivedUsage: () => undefined,
          streamFailed: () => undefined,
          upstreamMs: () => undefined,
        },
      );
    const refused = { status: 503, message: /No eligible provider/ };

    beforeEach(async () => {
      router = new ProviderRouter(
        loadGatewaySettings({
          GATEWAY_DATABASE_URL: "postgres://127.0.0.1/test",
          GATEWAY_REDIS_URL: "redis://127.0.0.1",
          GATEWAY_BREAKER_THRESHOLD: "2",
          GATEWAY_BREAKER_COOLDOWN_MS: String(COOLDOWN),
          GATEWAY_ROUTES_JSON: JSON.stringify({
            providers: { p: { url, format, retries: 0 } },
            models: { demo: ["p"] },
          }),
        }),
        new Telemetry(),
      );
      failing = true;
      await assert.rejects(send(false), refused);
      await assert.rejects(send(false), refused);
      failing = false;
      await delay(COOLDOWN + 10);
    });

    /** Starts the streamed request that tries the provider again. */
    async function probe() {
      const { body } = await send(true);
      assert.ok(body instanceof Readable);
      const data = once(body, "data");
      await delay(10);
      await assert.rejects(send(false), refused, "nothing was answered yet");
      stream?.write(part.chunk);
      assert.equal(String((await data)[0]), part.chunk);
      return body;
    }

    it("serves other requests while the stream goes on", async () => {
      const body = await probe();
      for (let i = 0; i < 3; i++) {
        assert.deepEqual((await send(false)).body, part.reply);
      }
      stream?.end(part.end);
      await once(body.resume(), "end");
      assert.deepEqual((await send(false)).body, part.reply);
    });

    it("stops sending requests if the stream breaks off", async () => {
      const body = await probe();
      stream?.destroy();
      await once(body.resume(), "error");
      await assert.rejects(send(false), refused);
    });
  });
}
