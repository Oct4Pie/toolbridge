import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";

import axios, { AxiosHeaders } from "axios";
import express from "express";

import { messagesHandler } from "../../../handlers/adapters/messages.js";
import { responsesHandler } from "../../../handlers/adapters/responses/index.js";
import chatCompletionsHandler from "../../../handlers/chatHandler.js";
import ollamaGenerateHandler from "../../../handlers/ollamaGenerateHandler.js";
import { configService } from "../../../services/index.js";

import type { AddressInfo } from "node:net";

type Backend = "openai" | "ollama";

const REASON = "rate limit reached";
const messages = [{ role: "user", content: "hi" }];
const routes: Record<string, object> = {
  "/v1/chat/completions": { messages },
  "/v1/messages": { messages, max_tokens: 5 },
  "/v1/responses": { input: "hi" },
  "/api/chat": { messages },
  "/api/generate": { prompt: "hi" },
};

const completion = (message: object, more: object = {}) => ({
  id: "c",
  object: "chat.completion",
  created: 1,
  model: "m",
  choices: [{ index: 0, message, finish_reason: "stop", ...more }],
});

describe("A backend that answers with status 200", () => {
  const adapter = axios.defaults.adapter;
  const getBackendMode = configService.getBackendMode;
  let server: Server;
  let base = "";

  before(async () => {
    const app = express();
    app.use(express.json());
    app.post(["/v1/chat/completions", "/api/chat"], chatCompletionsHandler);
    app.post("/v1/messages", messagesHandler);
    app.post("/v1/responses", responsesHandler(chatCompletionsHandler));
    app.post("/api/generate", ollamaGenerateHandler);
    server = createServer(app).listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    configService.getBackendMode = getBackendMode;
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

  /** The status and body a client gets if the backend sends this body. */
  async function ask(
    path: string,
    stream: boolean,
    body: unknown,
    { backend = "openai" as Backend, type = "application/json" } = {},
  ): Promise<{ status: number; text: string }> {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    configService.getBackendMode = () => backend;
    axios.defaults.adapter = async (config) => ({
      // Split, so that the start of a body is not all of it.
      data: stream
        ? Readable.from([text.slice(0, 9), text.slice(9)].map(Buffer.from), {
            objectMode: false,
          })
        : body,
      status: 200,
      statusText: "OK",
      headers: new AxiosHeaders({ "content-type": type }),
      config,
    });
    const reply = await fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream, ...routes[path] }),
    });
    return { status: reply.status, text: await reply.text() };
  }

  const failures: [string, unknown, number, string][] = [
    ["an error", { error: { message: REASON, code: 429 } }, 429, REASON],
    ["an error without a status", { error: REASON }, 502, REASON],
    [
      "an error and no choices",
      { error: { message: REASON }, choices: [] },
      502,
      REASON,
    ],
    [
      "an error in the choice",
      completion(
        { role: "assistant", content: "" },
        { finish_reason: "error", error: { message: REASON, code: 503 } },
      ),
      503,
      REASON,
    ],
    ["a web page", "<!doctype html><title>Sign in</title>", 502, "Sign in"],
    ["an empty body", "", 502, "The reply is empty."],
  ];

  for (const path of Object.keys(routes)) {
    for (const stream of [false, true]) {
      describe(`${path}, ${stream ? "streamed" : "not streamed"}`, () => {
        for (const [name, body, status, reason] of failures) {
          it(`reports ${name}`, async () => {
            const reply = await ask(path, stream, body);
            assert.equal(reply.status, status);
            assert.ok(reply.text.includes(reason), reply.text);
          });
        }

        it("accepts a reply with an empty error field", async () => {
          const message = { role: "assistant", content: "fine" };
          const whole = { ...completion(message), error: null };
          const chunk = (content: string, finish_reason: string | null) =>
            `data: ${JSON.stringify({
              ...whole,
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: { content }, finish_reason }],
            })}\n\n`;
          const reply = await ask(
            path,
            stream,
            stream
              ? `${chunk("so ", null)}${chunk("fine", "stop")}data: [DONE]\n\n`
              : whole,
            // Some backends label their streams like this.
            { type: "application/json" },
          );
          assert.equal(reply.status, 200);
          assert.ok(reply.text.includes("fine"), reply.text);
        });
      });
    }

    it(`reports an error from Ollama on ${path}`, async () => {
      const reply = await ask(
        path,
        false,
        { error: REASON },
        { backend: "ollama" },
      );
      assert.equal(reply.status, 502);
      assert.ok(reply.text.includes(REASON), reply.text);
    });
  }

  it("says so if the reply isn't streamed", async () => {
    const reply = await ask(
      "/v1/chat/completions",
      true,
      completion({ role: "assistant", content: "hi" }),
    );
    assert.equal(reply.status, 502);
    assert.match(reply.text, /a whole reply instead of a stream/);
  });

  it("leaves other streams alone, whatever is in them", async () => {
    const reply = await ask("/v1/chat/completions", true, "\n: hello\n\n", {
      type: "text/event-stream; charset=utf-8",
    });
    assert.equal(reply.status, 200);
  });
});
