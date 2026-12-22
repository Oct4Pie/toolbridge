import { once } from "node:events";
import { createServer, type Server } from "node:http";

import { expect } from "chai";
import { after, before, describe, it } from "mocha";

import {
  setupTestServer,
  type TestServerSetup,
} from "../utils/testServerHelpers.js";

import type { AddressInfo } from "node:net";

const TOOL_XML =
  "<toolbridge_calls><get_weather><city>Paris</city></get_weather></toolbridge_calls>";

const tools = [
  {
    name: "get_weather",
    description: "Weather by city",
    input_schema: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
];

interface Seen {
  auth?: string | undefined;
  body?: any;
}

function chunk(delta: object, finish: string | null = null): string {
  const body = {
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    created: 1,
    model: "mock",
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
  return `data: ${JSON.stringify(body)}\n\n`;
}

function mockBackend(seen: Seen): Server {
  return createServer((req, res) => {
    let data = "";
    req.on("data", (part: Buffer) => (data += part.toString()));
    req.on("end", () => {
      if (req.method !== "POST") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ object: "list", data: [] }));
        return;
      }
      seen.auth = req.headers.authorization;
      seen.body = JSON.parse(data);
      const content = data.includes("get_weather") ? TOOL_XML : "Hello there";
      const usage = {
        prompt_tokens: 11,
        completion_tokens: 3,
        total_tokens: 14,
      };
      if (!seen.body.stream) {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: "chatcmpl-mock",
            object: "chat.completion",
            created: 1,
            model: "mock",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content },
                finish_reason: "stop",
              },
            ],
            usage,
          }),
        );
        return;
      }
      res.setHeader("Content-Type", "text/event-stream");
      res.write(chunk({ role: "assistant", content: "" }));
      res.write(chunk({ content }));
      if (data.includes("cut short")) {
        res.end();
        return;
      }
      res.write(chunk({}, "stop"));
      res.end(
        `data: ${JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion.chunk", created: 1, model: "mock", choices: [], usage })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
}

function parseEvents(text: string): Array<{ event: string; data: any }> {
  return text
    .split("\n\n")
    .filter((frame) => frame.startsWith("event:"))
    .map((frame) => {
      const lines = frame.split("\n");
      return {
        event: (lines[0] ?? "").slice(7),
        data: JSON.parse((lines[1] ?? "").slice(6)),
      };
    });
}

describe("Anthropic Messages endpoint", function () {
  this.timeout(20000);
  const seen: Seen = {};
  const backend = mockBackend(seen);
  let proxy: TestServerSetup;

  const post = (path: string, body: object): Promise<Response> =>
    fetch(`${proxy.baseUrl}${path}?beta=true`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "client-key",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "fine-grained-tool-streaming-2025-05-14",
      },
      body: JSON.stringify(body),
    });

  before(async () => {
    backend.listen(0, "127.0.0.1");
    await once(backend, "listening");
    const port = (backend.address() as AddressInfo).port;
    proxy = await setupTestServer({
      backendMode: "openai",
      checkExisting: false,
      env: {
        BACKEND_LLM_BASE_URL: `http://127.0.0.1:${port}/v1`,
        BACKEND_LLM_API_KEY: "mock-key",
        TOOLBRIDGE_PASS_TOOLS: "false",
        TOOLBRIDGE_API_KEYS: "",
        DOTENV_CONFIG_PATH: "/dev/null",
      },
    });
  });

  after(async () => {
    await proxy?.cleanup();
    backend.close();
  });

  it("answers a plain message", async () => {
    const res = await post("/v1/messages", {
      model: "mock",
      max_tokens: 64,
      system: "Be brief.",
      messages: [{ role: "user", content: "Hi" }],
    });
    expect(res.status).to.equal(200);
    const body = await res.json();
    expect(body).to.deep.include({
      type: "message",
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Hello there" }],
    });
    expect(body.usage).to.include({ input_tokens: 11, output_tokens: 3 });
    expect(seen.auth).to.equal("Bearer mock-key");
    expect(seen.body.max_completion_tokens).to.equal(64);
  });

  it("returns XML tool calls as tool_use blocks", async () => {
    const res = await post("/v1/messages", {
      model: "mock",
      max_tokens: 64,
      tools,
      messages: [{ role: "user", content: "Weather in Paris?" }],
    });
    const body = await res.json();
    expect(body.stop_reason).to.equal("tool_use");
    expect(body.content.at(-1)).to.deep.include({
      type: "tool_use",
      name: "get_weather",
      input: { city: "Paris" },
    });
    expect(body.content.at(-1).id).to.match(/^[a-zA-Z0-9_-]+$/);
    expect(seen.body.tools).to.equal(undefined);
  });

  it("streams a tool call with the full event sequence", async () => {
    const res = await post("/v1/messages", {
      model: "mock",
      max_tokens: 64,
      stream: true,
      tools,
      messages: [{ role: "user", content: "Weather in Paris?" }],
    });
    expect(res.headers.get("content-type")).to.match(/text\/event-stream/);
    const list = parseEvents(await res.text());
    const names = list.map((e) => e.event);
    expect(names[0]).to.equal("message_start");
    expect(names.slice(-2)).to.deep.equal(["message_delta", "message_stop"]);
    const start = list.find(
      (e) =>
        e.event === "content_block_start" &&
        e.data.content_block.type === "tool_use",
    );
    expect(start?.data.content_block.name).to.equal("get_weather");
    const json = list
      .filter((e) => e.data.delta?.type === "input_json_delta")
      .map((e) => e.data.delta.partial_json)
      .join("");
    expect(JSON.parse(json)).to.deep.equal({ city: "Paris" });
    expect(list.at(-2)?.data.delta.stop_reason).to.equal("tool_use");
    expect(seen.body.stream_options).to.deep.equal({ include_usage: true });
  });

  it("turns a cut backend stream into an error event", async () => {
    const res = await post("/v1/messages", {
      model: "mock",
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "cut short" }],
    });
    const list = parseEvents(await res.text());
    const names = list.map((e) => e.event);
    expect(names).to.not.include("message_stop");
    expect(list.at(-1)?.data.error.type).to.equal("api_error");
  });

  it("returns Anthropic errors and counts tokens", async () => {
    const bad = await post("/v1/messages", { model: "mock", max_tokens: 5 });
    expect(bad.status).to.equal(400);
    expect((await bad.json()).error.type).to.equal("invalid_request_error");

    const malformed = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(malformed.status).to.equal(400);
    expect((await malformed.json()).type).to.equal("error");

    const count = await post("/v1/messages/count_tokens", {
      model: "mock",
      messages: [{ role: "user", content: "Hello" }],
    });
    expect(count.status).to.equal(200);
    expect((await count.json()).input_tokens).to.be.a("number");
  });
});
