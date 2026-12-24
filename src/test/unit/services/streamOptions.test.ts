import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";

import axios, { AxiosError, AxiosHeaders } from "axios";
import express from "express";

import { messagesHandler } from "../../../handlers/adapters/messages.js";
import { responsesHandler } from "../../../handlers/adapters/responses/index.js";
import chatCompletionsHandler from "../../../handlers/chatHandler.js";
import { logger } from "../../../logging/index.js";
import { configService } from "../../../services/index.js";
import { forgetRefusedStreamOptions } from "../../../utils/http/streamOptions.js";
import { forgetRefusedMedia } from "../../../utils/media/mediaPolicy.js";

import type { AddressInfo } from "node:net";

const REFUSAL = "Unrecognized request argument supplied: stream_options";
const messages = [{ role: "user", content: "hi" }];
const routes: Record<string, object> = {
  "/v1/chat/completions": { messages, stream_options: { include_usage: true } },
  "/v1/messages": { messages, max_tokens: 5 },
  "/v1/responses": { input: "hi" },
};

interface Sent {
  model: string;
  messages: { content: unknown }[];
  stream_options?: object;
}
type Refusal = { status: number; error: unknown } | undefined;

describe("A backend that refuses stream_options", () => {
  const original = {
    adapter: axios.defaults.adapter,
    getBackendMode: configService.getBackendMode,
    getMediaPolicy: configService.getMediaPolicy,
    warn: logger.warn,
  };
  let server: Server;
  let base = "";
  let sent: Sent[] = [];
  let warnings: string[] = [];
  let refuse: (body: Sent) => Refusal;

  before(async () => {
    const app = express();
    app.use(express.json());
    app.post("/v1/chat/completions", chatCompletionsHandler);
    app.post("/v1/messages", messagesHandler);
    app.post("/v1/responses", responsesHandler(chatCompletionsHandler));
    server = createServer(app).listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    sent = [];
    warnings = [];
    refuse = (body) =>
      body.stream_options && {
        status: 400,
        error: { error: { message: REFUSAL } },
      };
    forgetRefusedStreamOptions();
    forgetRefusedMedia();
    configService.getBackendMode = () => "openai";
    logger.warn = (message: unknown) => warnings.push(String(message));
    axios.defaults.adapter = async (config) => {
      const body = JSON.parse(String(config.data)) as Sent;
      sent.push(body);
      const refused = refuse(body);
      const chunk = (delta: object, finish_reason: string | null) =>
        `data: ${JSON.stringify({
          id: "c",
          object: "chat.completion.chunk",
          created: 1,
          model: body.model,
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`;
      const response = {
        data: Readable.from(
          [
            refused
              ? JSON.stringify(refused.error)
              : `${chunk({ content: "fine" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
          ],
          { objectMode: false },
        ),
        status: refused?.status ?? 200,
        statusText: "",
        headers: new AxiosHeaders({ "content-type": "text/event-stream" }),
        config,
      };
      if (refused) {
        throw new AxiosError("refused", undefined, config, {}, response);
      }
      return response;
    };
  });

  afterEach(() => {
    configService.getBackendMode = original.getBackendMode;
    configService.getMediaPolicy = original.getMediaPolicy;
    logger.warn = original.warn;
    if (original.adapter) {
      axios.defaults.adapter = original.adapter;
    } else {
      delete axios.defaults.adapter;
    }
  });

  after(() => {
    server.close();
    server.closeAllConnections();
  });

  async function ask(path: string, more: object = {}) {
    const reply = await fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "m",
        stream: true,
        ...routes[path],
        ...more,
      }),
    });
    return { status: reply.status, text: await reply.text() };
  }
  const asked = () => sent.map((body) => body.stream_options !== undefined);

  for (const path of Object.keys(routes)) {
    it(`gets ${path} without it, and is asked for it only once`, async () => {
      for (let i = 0; i < 3; i++) {
        const { status, text } = await ask(path);
        assert.equal(status, 200, text);
        assert.ok(text.includes("fine"), text);
      }
      assert.deepEqual(asked(), [true, false, false, false]);
      const [first, ...rest] = sent.map(({ stream_options: _, ...body }) =>
        JSON.stringify(body),
      );
      assert.ok(rest.every((body) => body === first));
      assert.equal(warnings.filter((w) => w.includes("token usage")).length, 1);
    });
  }

  const wordings: [number, unknown][] = [
    [400, { error: { message: "Unknown parameter: 'stream_options'." } }],
    [
      400,
      {
        error: {
          message:
            "Validation error at #/stream_options: Extra inputs are not permitted",
        },
      },
    ],
    [
      422,
      {
        detail: [
          {
            type: "extra_forbidden",
            loc: ["body", "stream_options"],
            msg: "Extra inputs are not permitted",
          },
        ],
      },
    ],
  ];
  for (const [status, error] of wordings) {
    it(`is recognised by ${JSON.stringify(error).slice(0, 70)}`, async () => {
      refuse = (body) => body.stream_options && { status, error };
      assert.equal((await ask("/v1/messages")).status, 200);
      assert.deepEqual(asked(), [true, false]);
    });
  }

  it("is still asked for it by other models", async () => {
    refuse = (body) =>
      body.model === "m" && body.stream_options
        ? { status: 400, error: { error: { message: REFUSAL } } }
        : undefined;
    await ask("/v1/messages");
    await ask("/v1/messages", { model: "other" });
    await ask("/v1/messages", { model: "other" });
    assert.deepEqual(asked(), [true, false, true, true]);
  });

  it("isn't confused with one that refuses the request for another reason", async () => {
    refuse = () => ({
      status: 400,
      error: { error: { message: "max_tokens is too large" } },
    });
    const { status, text } = await ask("/v1/messages");
    assert.equal(status, 400);
    assert.ok(text.includes("max_tokens is too large"), text);
    assert.equal(sent.length, 1);
  });

  it("isn't remembered if the request fails without it as well", async () => {
    refuse = () => ({
      status: 400,
      error: { error: { message: 'bad request: {"stream_options":{}}' } },
    });
    assert.equal((await ask("/v1/messages")).status, 400);
    assert.equal((await ask("/v1/messages")).status, 400);
    assert.deepEqual(asked(), [true, false, true, false]);
  });

  it("can refuse images as well", async () => {
    configService.getMediaPolicy = () => "strip";
    const standard = refuse;
    refuse = (body) =>
      standard(body) ??
      (JSON.stringify(body.messages).includes("image_url")
        ? {
            status: 400,
            error: { error: { message: "m is not a multimodal model" } },
          }
        : undefined);
    const { status, text } = await ask("/v1/chat/completions", {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Look" },
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
            },
          ],
        },
      ],
    });
    assert.equal(status, 200, text);
    assert.deepEqual(asked(), [true, false, false]);
  });
});
