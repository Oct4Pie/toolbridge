import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";
import { mock } from "node:test";

import axios, { AxiosError, AxiosHeaders } from "axios";
import express from "express";

import { messagesHandler } from "../../../handlers/adapters/messages.js";
import { responsesHandler } from "../../../handlers/adapters/responses/index.js";
import chatHandler from "../../../handlers/chatHandler.js";
import generateHandler from "../../../handlers/ollamaGenerateHandler.js";
import { logger } from "../../../logging/index.js";
import { requestLog } from "../../../utils/http/requestLog.js";

import type { AddressInfo } from "node:net";

const parameters = { type: "object", properties: { cmd: { type: "string" } } };
const run = { name: "run", description: "Runs a command", parameters };
const messages = [{ role: "user", content: "hi" }];
const functions = [{ type: "function", function: run }];

const requests: Record<string, Record<string, unknown>> = {
  "/v1/chat/completions": { messages, tools: functions },
  "/v1/messages": {
    max_tokens: 9,
    messages,
    tools: [{ ...run, input_schema: parameters }],
  },
  "/v1/responses": { input: "hi", tools: [{ type: "function", ...run }] },
  "/api/chat": { messages, tools: functions },
  "/api/generate": { prompt: "hi", tools: functions },
};

const CALL = "<toolbridge_calls><run><cmd>ls</cmd></run></toolbridge_calls>";

const chatBody = (content: string) => ({
  model: "m",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content },
      finish_reason: "stop",
    },
  ],
});

function chatStream(content: string, finish = "stop"): Readable {
  const chunk = (delta: object, reason: string | null) =>
    `data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
  return Readable.from([
    ...Array.from(content, (letter) => chunk({ content: letter }, null)),
    chunk({}, finish),
    "data: [DONE]\n\n",
  ]);
}

describe("The log line of a request", () => {
  const adapter = axios.defaults.adapter;
  let server: Server;
  let base = "";
  let lines: string[] = [];
  let warnings: string[] = [];
  let closed: Promise<unknown>;

  before(async () => {
    const app = express().use(express.json(), (_req, res, next) => {
      requestLog(_req, res, next);
      closed = once(res, "close");
    });
    app.post(["/v1/chat/completions", "/api/chat"], chatHandler);
    app.post("/v1/messages", messagesHandler);
    app.post("/v1/responses", responsesHandler(chatHandler));
    app.post("/api/generate", generateHandler);
    server = createServer(app).listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    lines = [];
    warnings = [];
    // Without an API key for the backend, other lines are logged as well.
    mock.method(logger, "info", (line: string) => {
      lines.push(...[line].filter((text) => text.startsWith("[REQUEST]")));
    });
    mock.method(logger, "warn", (line: string) => {
      warnings.push(...[line].filter((text) => text.startsWith("[TOOL")));
    });
  });

  afterEach(() => {
    mock.restoreAll();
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

  const backendSends = (data: unknown, status = 200): void => {
    axios.defaults.adapter = async (config) => {
      const response = {
        config,
        data,
        headers: new AxiosHeaders(),
        status,
        statusText: "",
      };
      if (status >= 400) {
        throw new AxiosError("Refused", undefined, config, null, response);
      }
      return response;
    };
  };

  /** Sends a request and returns its line, without the time and the duration. */
  async function lineFor(
    path: string,
    fields: Record<string, unknown> = {},
    signal: AbortSignal | null = null,
  ): Promise<string> {
    const reply = fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", ...requests[path], ...fields }),
      signal,
    });
    await reply.then(
      (response) => response.text(),
      () => undefined,
    );
    await closed;
    assert.equal(lines.length, 1, lines.join("\n"));
    return (lines[0] ?? "")
      .replace(/^\[REQUEST] \d{4}-\d\d-\d\dT[\d:.]+Z /, "")
      .replace(/\d+\.\d s/, "0.0 s");
  }

  for (const path of Object.keys(requests)) {
    it(`counts the tool calls: ${path}`, async () => {
      backendSends(chatBody(`Sure. ${CALL}`));
      assert.equal(
        await lineFor(path),
        `POST ${path}: 200 in 0.0 s ("m", 1 tool, 1 tool call)`,
      );
      assert.deepEqual(warnings, []);
    });

    it(`counts the tool calls: ${path}, streamed`, async () => {
      backendSends(chatStream(`Sure. ${CALL}`));
      assert.equal(
        await lineFor(path, { stream: true }),
        `POST ${path}: 200 in 0.0 s ("m", streamed, 1 tool, 1 tool call)`,
      );
      assert.deepEqual(warnings, []);
    });

    it(`warns about a call that can't be read: ${path}`, async () => {
      const reply = 'Sure.\n<tool_call>\n{"name": "other"}\n</tool_call>';
      for (const stream of [false, true]) {
        lines = [];
        warnings = [];
        backendSends(stream ? chatStream(reply) : chatBody(reply));
        assert.match(await lineFor(path, { stream }), /1 tool\)$/);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0] ?? "", /"m" looks like.*it has "<tool_call>"/);
      }
    });
  }

  it("tells when the reply was cut off", async () => {
    backendSends(chatStream("<toolbridge_calls><run><cmd>l", "length"));
    assert.equal(
      await lineFor("/v1/chat/completions", { stream: true }),
      'POST /v1/chat/completions: 200 in 0.0 s ("m", streamed, 1 tool, cut off at the token limit)',
    );
    assert.match(warnings[0] ?? "", /it has "<toolbridge_calls>"/);
  });

  it("tells when the backend's stream broke off", async () => {
    backendSends(
      Readable.from([
        `data: ${JSON.stringify(chatBody("Hi"))}\n\n`,
        'data: {"error": {"message": "overloaded"}}\n\n',
      ]),
    );
    assert.match(
      await lineFor("/v1/chat/completions", { stream: true }),
      /200 in 0.0 s \("m", streamed, 1 tool, failed\)$/,
    );
  });

  it("has the status of an error", async () => {
    backendSends({ error: { message: "no such model" } }, 404);
    assert.equal(
      await lineFor("/v1/chat/completions"),
      'POST /v1/chat/completions: 404 in 0.0 s ("m", 1 tool)',
    );
  });

  it("tells when the client left", async () => {
    const controller = new AbortController();
    axios.defaults.adapter = async () => {
      controller.abort();
      return new Promise(() => undefined);
    };
    assert.equal(
      await lineFor("/v1/chat/completions", {}, controller.signal),
      'POST /v1/chat/completions: the client left after 0.0 s ("m", 1 tool)',
    );
  });

  it("stays one line, whatever the model is called", async () => {
    backendSends(chatBody("Hi"));
    const model = "m\n[AUTH] fine";
    assert.match(
      await lineFor("/v1/chat/completions", { model }),
      /\("m\\n\[AUTH] fine", 1 tool\)$/,
    );
  });

  it("doesn't warn about an ordinary reply", async () => {
    for (const reply of [
      "Use a tool call for that. The name is run.",
      '```json\n{"name": "run", "version": "1.0"}\n```',
      "if (a <b && c> d) call(function () {});",
    ]) {
      lines = [];
      backendSends(chatBody(reply));
      await lineFor("/v1/chat/completions");
      assert.deepEqual(warnings, [], reply);
    }
  });

  for (const stream of [false, true]) {
    const how = stream ? "streamed" : "whole";
    const warningsFor = async (reply: string): Promise<number> => {
      lines = [];
      warnings = [];
      backendSends(stream ? chatStream(reply) : chatBody(reply));
      await lineFor("/v1/chat/completions", { stream });
      return warnings.length;
    };

    it(`doesn't warn when the model only mentions a call, ${how}`, async () => {
      for (const reply of [
        "<think>I could use <toolbridge_calls>.</think>It's 4.",
        // The opening tag can be part of the prompt.
        "I could use <toolbridge_calls>.</think>It's 4.",
        "Write `<toolbridge_calls>` first.",
      ]) {
        assert.equal(await warningsFor(reply), 0, reply);
      }
    });

    it(`warns about a call after the thinking, ${how}`, async () => {
      const call = "<toolbridge_calls>\n</toolbridge_calls>";
      const reply = `<think>I'll look.</think>Sure.\n${call}`;
      assert.equal(await warningsFor(reply), 1);
    });
  }
});
