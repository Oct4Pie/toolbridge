import assert from "node:assert/strict";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";

import { ROOT_CONTEXT } from "@opentelemetry/api";

import { ProviderRouter } from "../../gateway/provider.js";
import { loadGatewaySettings } from "../../gateway/settings.js";
import { Telemetry } from "../../gateway/telemetry.js";
import { forgetRefusedStreamOptions } from "../../utils/http/streamOptions.js";

import { listen, stop } from "./fixtures.js";

import type { Readable } from "node:stream";

const PRIVATE = "private provider detail";

describe("gateway with a provider that refuses stream_options", () => {
  let sent: Record<string, unknown>[] = [];
  let answer: (body: Record<string, unknown>) => [number, string] | undefined;
  const server = createServer((req, res) => {
    let data = "";
    req.setEncoding("utf8").on("data", (chunk: string) => (data += chunk));
    req.on("end", () => {
      const body = JSON.parse(data) as Record<string, unknown>;
      sent.push(body);
      const [status, message] = answer(body) ?? [200, ""];
      res.statusCode = status;
      if (status !== 200) {
        res.end(JSON.stringify({ error: { message } }));
        return;
      }
      res.setHeader("content-type", "text/event-stream");
      res.end(
        'data: {"choices":[{"index":0,"delta":{"content":"fine"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
    });
  });
  let url: string;
  let router: ProviderRouter;

  before(async () => {
    url = await listen(server);
  });
  after(() => stop(server));
  beforeEach(() => {
    sent = [];
    answer = (body) =>
      body["stream_options"]
        ? [400, `Unknown parameter: 'stream_options'. ${PRIVATE}`]
        : undefined;
    forgetRefusedStreamOptions();
    router = new ProviderRouter(
      loadGatewaySettings({
        GATEWAY_DATABASE_URL: "postgres://127.0.0.1/test",
        GATEWAY_REDIS_URL: "redis://127.0.0.1",
        GATEWAY_BREAKER_THRESHOLD: "1",
        GATEWAY_ROUTES_JSON: JSON.stringify({
          providers: { p: { url } },
          models: { demo: ["p"] },
        }),
      }),
      new Telemetry(),
    );
  });

  async function ask(): Promise<string> {
    const body = {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      stream_options: { include_usage: true },
    };
    const result = await router.dispatch(
      [{ provider: "p", model: "m" }],
      new Map([["p", JSON.stringify(body)]]),
      {
        stream: true,
        signal: new AbortController().signal,
        ctx: ROOT_CONTEXT,
        providerSelected: () => undefined,
        receivedUsage: () => undefined,
        streamFailed: () => undefined,
        upstreamMs: () => undefined,
      },
    );
    return text(result.body as Readable);
  }
  const asked = () => sent.map((body) => "stream_options" in body);

  it("sends the request again without it, and then stops asking", async () => {
    assert.match(await ask(), /fine/);
    assert.match(await ask(), /fine/);
    assert.deepEqual(asked(), [true, false, false]);
    assert.deepEqual(sent[1], {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    });
  });

  it("reports any other refusal without the provider's message", async () => {
    answer = () => [400, PRIVATE];
    await assert.rejects(ask(), (error: Error) => {
      assert.equal((error as Error & { status: number }).status, 400);
      assert.equal(error.message, "Provider rejected the request");
      return true;
    });
    assert.equal(sent.length, 1);
  });

  it("reports the second error if the request fails without it as well", async () => {
    const refusal = answer;
    answer = (body) => refusal(body) ?? [503, PRIVATE];
    await assert.rejects(ask(), { status: 503 });
    assert.deepEqual(asked(), [true, false]);
  });
});
