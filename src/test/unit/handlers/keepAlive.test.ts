import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { PassThrough } from "node:stream";
import { mock } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import axios, { AxiosHeaders } from "axios";
import express from "express";

import { responsesHandler } from "../../../handlers/adapters/responses/index.js";
import chatHandler from "../../../handlers/chatHandler.js";

import type { AddressInfo } from "node:net";

const KEEP_ALIVE_MS = 10_000;

const parameters = {
  type: "object",
  properties: { path: { type: "string" }, text: { type: "string" } },
};
const tool = { name: "write", description: "Writes a file", parameters };
const messages = [{ role: "user", content: "hi" }];

const chatRequest = {
  model: "m",
  stream: true,
  messages,
  tools: [{ type: "function", function: tool }],
};

const requests = {
  "/v1/chat/completions": chatRequest,
  "/v1/responses": {
    model: "m",
    stream: true,
    input: "hi",
    tools: [{ type: "function", ...tool }],
  },
  "/api/chat": chatRequest,
};

const ARGUMENTS = { path: "a.txt", text: "one two" };
const CALL_START = "<toolbridge_calls><write><path>a.txt</path><text>one";
const CALL_END = " two</text></write></toolbridge_calls>";

const backends = {
  openai: (content: string, last = false) =>
    `data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta: { content }, finish_reason: last ? "stop" : null }] })}\n\n`,
  ollama: (content: string, done = false) =>
    `${JSON.stringify({ model: "m", message: { role: "assistant", content }, done })}\n`,
};

/** The arguments of each call that the reply delivers. */
function argumentsIn(body: string): unknown[] {
  return body
    .split("\n")
    .map((line) => line.replace(/^data: /, ""))
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, any>)
    .flatMap((data) => {
      const calls = (data["choices"]?.[0]?.delta ?? data["message"])
        ?.tool_calls;
      return data["type"] === "response.function_call_arguments.done"
        ? [data["arguments"]]
        : (calls ?? []).map((call: any) => call.function.arguments);
    })
    .map((args) => (typeof args === "string" ? JSON.parse(args) : args));
}

describe("While the model writes a long call", () => {
  const adapter = axios.defaults.adapter;
  let server: Server;
  let base = "";
  let backend: PassThrough;

  before(async () => {
    const app = express().use(express.json());
    app.post(["/v1/chat/completions", "/api/chat"], chatHandler);
    app.post("/v1/responses", responsesHandler(chatHandler));
    server = createServer(app).listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    mock.timers.enable({ apis: ["setInterval"] });
    backend = new PassThrough();
    axios.defaults.adapter = async (config) => ({
      config,
      data: backend,
      headers: new AxiosHeaders(),
      status: 200,
      statusText: "OK",
    });
  });

  afterEach(() => {
    mock.timers.reset();
    backend.destroy();
    if (adapter) {
      axios.defaults.adapter = adapter;
    } else {
      delete axios.defaults.adapter;
    }
  });

  after(() => {
    server.close();
    server.closeAllConnections();
  });

  /** Lets time pass until the reply starts. */
  async function firstBytes(reply: Promise<Response>): Promise<Response> {
    for (let i = 0; i < 500; i++) {
      mock.timers.tick(KEEP_ALIVE_MS);
      const response = await Promise.race([reply, nextTurn()]);
      if (response) {
        return response;
      }
    }
    return assert.fail("nothing was sent");
  }

  for (const [path, body] of Object.entries(requests)) {
    for (const format of ["openai", "ollama"] as const) {
      it(`${path} stays active, with an ${format} backend`, async () => {
        const piece = backends[format];
        backend.write(piece(CALL_START));
        const reply = await firstBytes(
          fetch(base + path, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-backend-format": format,
            },
            body: JSON.stringify(body),
          }),
        );
        assert.equal(reply.status, 200);
        backend.end(
          piece(CALL_END) +
            piece("", true) +
            (format === "openai" ? "data: [DONE]\n\n" : ""),
        );
        const text = await reply.text();
        const before = text.slice(0, text.search(/"tool_calls"|"response\./));
        if (path === "/api/chat") {
          const line = JSON.parse(before.split("\n")[0] ?? "");
          assert.deepEqual(line.message, { role: "assistant", content: "" });
          assert.equal(line.done, false);
        } else {
          assert.match(before, /^(: keep-alive\n\n)+/);
        }
        assert.ok(!text.includes("toolbridge_calls"), text);
        assert.deepEqual(argumentsIn(text), [ARGUMENTS]);
      });
    }
  }
});
