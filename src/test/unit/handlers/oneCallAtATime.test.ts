import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";

import axios, { AxiosHeaders } from "axios";
import express from "express";
import { after, afterEach, before, describe, it } from "mocha";

import { messagesHandler } from "../../../handlers/adapters/messages.js";
import { responsesHandler } from "../../../handlers/adapters/responses/index.js";
import chatHandler from "../../../handlers/chatHandler.js";

import type { AddressInfo } from "node:net";

const parameters = { type: "object", properties: { cmd: { type: "string" } } };
const run = { name: "run", description: "Runs a command", parameters };
const messages = [{ role: "user", content: "hi" }];

/** Each endpoint's request, and how it asks for one call at a time. */
const endpoints: Record<string, { body: object; one: object }> = {
  "/v1/chat/completions": {
    body: { messages, tools: [{ type: "function", function: run }] },
    one: { parallel_tool_calls: false },
  },
  "/v1/messages": {
    body: {
      max_tokens: 9,
      messages,
      tools: [{ name: "run", input_schema: parameters }],
    },
    one: { tool_choice: { type: "auto", disable_parallel_tool_use: true } },
  },
  "/v1/responses": {
    body: { input: "hi", tools: [{ type: "function", ...run }] },
    one: { parallel_tool_calls: false },
  },
};

const call = (cmd: string): string => `<run><cmd>${cmd}</cmd></run>`;
const wrapped = (calls: string): string =>
  `<toolbridge_calls>${calls}</toolbridge_calls>`;

const replies = {
  "in one wrapper": wrapped(call("first") + call("second")),
  "in two wrappers": `${wrapped(call("first"))}\n${wrapped(call("second"))}`,
  "without a wrapper": `${call("first")}\n${call("second")}`,
};

const INSTRUCTION = "Call at most one tool in a reply";

describe("One tool call at a time with passTools=false", () => {
  const adapter = axios.defaults.adapter;
  let server: Server;
  let base = "";
  let sent = "";

  before(async () => {
    const app = express().use(express.json());
    app.post("/v1/chat/completions", chatHandler);
    app.post("/v1/messages", messagesHandler);
    app.post("/v1/responses", responsesHandler(chatHandler));
    server = createServer(app).listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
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

  /** What the client gets for a request that the backend answers like this. */
  async function replyTo(
    path: string,
    fields: object,
    text: string,
    headers: Record<string, string> = {},
  ): Promise<string> {
    const isOllama = headers["x-backend-format"] === "ollama";
    const openaiChunk = (delta: object, reason: string | null): string =>
      `data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
    const ollamaChunk = (content: string, done: boolean): string =>
      `${JSON.stringify({ model: "m", message: { role: "assistant", content }, done })}\n`;
    const pieces = text.match(/[\s\S]{1,7}/g) ?? [];
    const stream = isOllama
      ? [
          ...pieces.map((piece) => ollamaChunk(piece, false)),
          ollamaChunk("", true),
        ]
      : [
          ...pieces.map((content) => openaiChunk({ content }, null)),
          openaiChunk({}, "stop"),
          "data: [DONE]\n\n",
        ];
    const message = { role: "assistant", content: text };
    const whole = isOllama
      ? { model: "m", message, done: true }
      : { model: "m", choices: [{ index: 0, message, finish_reason: "stop" }] };

    axios.defaults.adapter = async (config) => {
      sent = String(config.data);
      return {
        config,
        data: JSON.parse(sent).stream ? Readable.from(stream) : whole,
        headers: new AxiosHeaders(),
        status: 200,
        statusText: "",
      };
    };
    const response = await fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ model: "m", ...endpoints[path]?.body, ...fields }),
    });
    return response.text();
  }

  for (const [path, { one }] of Object.entries(endpoints)) {
    for (const stream of [false, true]) {
      const name = `${path}${stream ? ", streamed" : ""}`;

      it(`keeps the first call only: ${name}`, async () => {
        for (const [where, text] of Object.entries(replies)) {
          const reply = await replyTo(path, { ...one, stream }, text);
          assert.ok(reply.includes("first"), `${where}: ${reply}`);
          assert.ok(!reply.includes("second"), `${where}: ${reply}`);
          assert.ok(sent.includes(INSTRUCTION));
        }
      });

      it(`keeps every call unless asked: ${name}`, async () => {
        for (const [where, text] of Object.entries(replies)) {
          const reply = await replyTo(path, { stream }, text);
          assert.ok(reply.includes("first"), `${where}: ${reply}`);
          assert.ok(reply.includes("second"), `${where}: ${reply}`);
          assert.ok(!sent.includes(INSTRUCTION));
        }
      });
    }
  }

  for (const stream of [false, true]) {
    const how = stream ? "streamed" : "whole";
    const fields = { parallel_tool_calls: false, stream };

    it(`keeps the first call from an Ollama backend, ${how}`, async () => {
      for (const [where, text] of Object.entries(replies)) {
        const reply = await replyTo("/v1/chat/completions", fields, text, {
          "x-backend-format": "ollama",
        });
        assert.ok(reply.includes("first"), `${where}: ${reply}`);
        assert.ok(!reply.includes("second"), `${where}: ${reply}`);
        assert.ok(sent.includes(INSTRUCTION));
      }
    });

    it(`leaves it to the backend with native tools, ${how}`, async () => {
      await replyTo("/v1/chat/completions", fields, "Hi", {
        "x-toolbridge-pass-tools": "true",
      });
      assert.equal(JSON.parse(sent).parallel_tool_calls, false);
      assert.ok(!sent.includes(INSTRUCTION));
    });
  }

  it("keeps the text before the call", async () => {
    const text = `Let me look.\n${replies["in two wrappers"]}`;
    for (const stream of [false, true]) {
      const reply = await replyTo(
        "/v1/messages",
        { ...endpoints["/v1/messages"]?.one, stream },
        text,
      );
      assert.ok(reply.includes("Let me "), reply);
      assert.ok(!reply.includes("second"), reply);
    }
  });
});
