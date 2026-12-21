import { once } from "node:events";

import { expect } from "chai";
import express, { type Request, type Response } from "express";
import { after, before, describe, it } from "mocha";
import OpenAI from "openai";

import {
  setupTestServer,
  type TestServerSetup,
} from "../utils/testServerHelpers.js";

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

interface ChatBody {
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  messages: Array<{ role: string; content: unknown }>;
}

function replyFor(body: ChatBody): string {
  const last = String(body.messages.at(-1)?.content ?? "");
  if (last.includes("weather")) {
    return "<toolbridge_calls><get_weather><city>Paris</city></get_weather></toolbridge_calls>";
  }
  if (last.includes("patch")) {
    return "<toolbridge_calls><apply_patch><input>*** Begin Patch</input></apply_patch></toolbridge_calls>";
  }
  return "Hello there";
}

function chunk(delta: object, finish: string | null = null): string {
  const data = {
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1,
    model: "mock",
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
  return `data: ${JSON.stringify(data)}\n\n`;
}

function mockChat(req: Request, res: Response): void {
  const body = req.body as ChatBody;
  if (JSON.stringify(body.messages).includes("fail please")) {
    res.status(500).json({ error: { message: "backend broke" } });
    return;
  }
  const text = replyFor(body);
  const usage = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 };
  if (!body.stream) {
    res.json({
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1,
      model: "mock",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: text },
          finish_reason: "stop",
        },
      ],
      usage,
    });
    return;
  }
  res.setHeader("Content-Type", "text/event-stream");
  const half = Math.floor(text.length / 2);
  res.write(chunk({ role: "assistant", content: text.slice(0, half) }));
  res.write(chunk({ content: text.slice(half) }));
  res.write(chunk({}, "stop"));
  if (body.stream_options?.include_usage) {
    res.write(
      `data: ${JSON.stringify({ id: "chatcmpl-1", choices: [], usage })}\n\n`,
    );
  }
  res.end("data: [DONE]\n\n");
}

const weather = {
  type: "function" as const,
  name: "get_weather",
  strict: false,
  parameters: {
    type: "object",
    properties: { city: { type: "string" } },
    required: ["city"],
  },
};

describe("Responses API through the proxy", function () {
  this.timeout(30000);
  let backend: Server;
  let proxy: TestServerSetup;
  let client: OpenAI;

  before(async () => {
    const app = express();
    app.post("/v1/chat/completions", express.json(), mockChat);
    backend = app.listen(0, "127.0.0.1");
    await once(backend, "listening");
    const port = (backend.address() as AddressInfo).port;
    proxy = await setupTestServer({
      backendMode: "openai",
      checkExisting: false,
      env: {
        BACKEND_LLM_BASE_URL: `http://127.0.0.1:${port}/v1`,
        BACKEND_LLM_API_KEY: "test",
        TOOLBRIDGE_PASS_TOOLS: "false",
      },
    });
    client = new OpenAI({
      baseURL: proxy.openaiBaseUrl,
      apiKey: "test",
      maxRetries: 0,
    });
  });

  after(async () => {
    await proxy.cleanup();
    backend.close();
  });

  it("answers a plain request", async () => {
    const response = await client.responses.create({
      model: "mock",
      input: "hi",
    });
    expect(response.status).to.equal("completed");
    expect(response.output_text).to.equal("Hello there");
    expect(response.usage?.total_tokens).to.equal(10);
  });

  it("returns XML tool calls as function_call items", async () => {
    const response = await client.responses.create({
      model: "mock",
      input: "weather in Paris?",
      tools: [weather],
    });
    const call = response.output.find((item) => item.type === "function_call");
    expect(call).to.include({ name: "get_weather" });
    expect(JSON.parse((call as { arguments: string }).arguments)).to.deep.equal(
      {
        city: "Paris",
      },
    );
  });

  it("streams a function call the SDK can accumulate", async () => {
    const stream = client.responses.stream({
      model: "mock",
      input: "weather in Paris?",
      tools: [weather],
    });
    const final = await stream.finalResponse();
    const call = final.output.find((item) => item.type === "function_call");
    expect(call).to.include({ name: "get_weather", status: "completed" });
    expect(final.status).to.equal("completed");
  });

  it("streams custom tool calls with raw input", async () => {
    const stream = client.responses.stream({
      model: "mock",
      input: "apply this patch",
      tools: [
        {
          type: "custom",
          name: "apply_patch",
          format: {
            type: "grammar",
            syntax: "lark",
            definition: "start: /.+/",
          },
        },
      ] as never,
    });
    const final = await stream.finalResponse();
    const call = final.output.find(
      (item) => (item.type as string) === "custom_tool_call",
    );
    expect(call).to.include({ name: "apply_patch", input: "*** Begin Patch" });
  });

  it("passes backend errors as OpenAI errors", async () => {
    try {
      await client.responses.create({ model: "mock", input: "fail please" });
      expect.fail("expected an error");
    } catch (error: unknown) {
      expect(error).to.be.instanceOf(OpenAI.APIError);
      expect((error as InstanceType<typeof OpenAI.APIError>).status).to.equal(
        500,
      );
    }
  });

  it("rejects previous_response_id", async () => {
    try {
      await client.responses.create({
        model: "mock",
        input: "hi",
        previous_response_id: "resp_1",
      });
      expect.fail("expected an error");
    } catch (error: unknown) {
      expect((error as InstanceType<typeof OpenAI.APIError>).status).to.equal(
        400,
      );
    }
  });
});
