import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { Readable } from "node:stream";

import { ROOT_CONTEXT } from "@opentelemetry/api";

import { ProviderRouter } from "../../gateway/provider.js";
import { loadGatewaySettings } from "../../gateway/settings.js";
import { Telemetry } from "../../gateway/telemetry.js";

import { listen, stop } from "./fixtures.js";

describe("breaker and clients that stop reading", () => {
  const chunk = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "a".repeat(16_000) } }] })}\n\n`;
  const closed: Array<Promise<unknown>> = [];
  let breaksOff = false;

  // Writes for as long as the gateway reads.
  function write(res: ServerResponse): void {
    while (!res.destroyed && res.write(chunk));
    res.once("drain", () => write(res));
  }
  const server = createServer((req, res) => {
    req.resume().on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      closed.push(once(res, "close"));
      if (breaksOff) {
        res.write(chunk);
        setTimeout(() => res.destroy(), 20);
      } else {
        write(res);
      }
    });
  });
  let router: ProviderRouter;

  before(async () => {
    router = new ProviderRouter(
      loadGatewaySettings({
        GATEWAY_DATABASE_URL: "postgres://127.0.0.1/test",
        GATEWAY_REDIS_URL: "redis://127.0.0.1",
        GATEWAY_BREAKER_THRESHOLD: "1",
        GATEWAY_ROUTES_JSON: JSON.stringify({
          providers: { p: { url: await listen(server), retries: 0 } },
          models: { demo: ["p"] },
        }),
      }),
      new Telemetry(),
    );
  });
  after(() => stop(server));

  async function open(): Promise<Readable> {
    const { body } = await router.dispatch(
      [{ provider: "p", model: "m" }],
      new Map([["p", "{}"]]),
      {
        stream: true,
        // The client is still connected.
        signal: new AbortController().signal,
        ctx: ROOT_CONTEXT,
        providerSelected: () => undefined,
        receivedUsage: () => undefined,
        streamFailed: () => undefined,
        upstreamMs: () => undefined,
      },
    );
    assert.ok(body instanceof Readable);
    return body;
  }

  it("keeps the provider in use, and closes its streams", async () => {
    for (let i = 0; i < 3; i++) {
      for await (const _ of await open()) {
        break;
      }
    }
    await Promise.all(closed);
    (await open()).destroy();
  });

  it("still opens when the provider breaks off", async () => {
    breaksOff = true;
    await once((await open()).resume(), "error");
    await assert.rejects(open(), { status: 503 });
  });
});
