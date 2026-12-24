import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";

import axios, {
  AxiosError,
  AxiosHeaders,
  type InternalAxiosRequestConfig,
} from "axios";
import { expect } from "chai";
import express from "express";
import { after, afterEach, before, beforeEach, describe, it } from "mocha";

import { messagesHandler } from "../../../handlers/adapters/messages.js";
import { responsesHandler } from "../../../handlers/adapters/responses/index.js";
import chatCompletionsHandler from "../../../handlers/chatHandler.js";
import ollamaShowHandler from "../../../handlers/ollamaShowHandler.js";
import ollamaTagsHandler from "../../../handlers/ollamaTagsHandler.js";
import openaiModelInfoHandler from "../../../handlers/openaiModelInfoHandler.js";
import openaiModelsHandler from "../../../handlers/openaiModelsHandler.js";
import { configService } from "../../../services/index.js";

import type { AddressInfo } from "node:net";

/** A backend's answer: a status and a body, or the code of a failed connection. */
type Answer = { status: number; body: unknown } | string;

// A date, since ToolBridge itself waits and retries for a number of seconds.
const RETRY_AFTER = "Thu, 24 Dec 2026 10:00:00 GMT";
const messages = [{ role: "user", content: "hi" }];
const routes: Record<string, object> = {
  "/v1/chat/completions": { messages },
  "/v1/messages": { messages, max_tokens: 5 },
  "/v1/responses": { input: "hi" },
  "/api/chat": { messages, stream: false },
};

function failure(config: InternalAxiosRequestConfig, answer: Answer): Error {
  if (typeof answer === "string") {
    return new AxiosError("", answer, config, {});
  }
  const { status, body } = answer;
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new AxiosError(
    `Request failed with status code ${status}`,
    "ERR_BAD_REQUEST",
    config,
    {},
    {
      status,
      statusText: "",
      headers: new AxiosHeaders({ "retry-after": RETRY_AFTER }),
      config,
      data: config.responseType === "stream" ? Readable.from([text]) : body,
    },
  );
}

describe("Errors from the backend", () => {
  const adapter = axios.defaults.adapter;
  const { getBackendMode, getBackendApiKey } = configService;
  let server: Server;
  let base = "";
  let answers: { openai?: Answer; ollama?: Answer };
  let key = 0;

  before(async () => {
    const app = express();
    app.use(express.json());
    app.post(["/v1/chat/completions", "/api/chat"], chatCompletionsHandler);
    app.post("/v1/messages", messagesHandler);
    app.post("/v1/responses", responsesHandler(chatCompletionsHandler));
    app.get("/v1/models", openaiModelsHandler);
    app.get("/v1/models/:model", openaiModelInfoHandler);
    app.get("/api/tags", ollamaTagsHandler);
    app.post("/api/show", ollamaShowHandler);
    server = createServer(app).listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    configService.getBackendMode = () => "openai";
    // The clients' keys are sent, so that each gets its own model list.
    configService.getBackendApiKey = () => "";
    axios.defaults.adapter = async (config) => {
      const ollama = /\/api\/(chat|show|tags)$/.test(config.url ?? "");
      const answer = ollama ? answers.ollama : answers.openai;
      if (answer) {
        throw failure(config, answer);
      }
      return {
        data: { data: [{ id: "known" }] },
        status: 200,
        statusText: "OK",
        headers: {},
        config,
      };
    };
  });

  afterEach(() => {
    Object.assign(configService, { getBackendMode, getBackendApiKey });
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

  async function ask(
    path: string,
    body?: object,
  ): Promise<{ status: number; retryAfter: string | null; body: any }> {
    const reply = await fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        // Model lists are cached for each key.
        authorization: `Bearer key-${key++}`,
      },
      ...(body && { body: JSON.stringify({ model: "m", ...body }) }),
    });
    return {
      status: reply.status,
      retryAfter: reply.headers.get("retry-after"),
      body: await reply.json(),
    };
  }

  const quota = {
    message: "You exceeded your quota",
    type: "insufficient_quota",
    param: null,
    code: "insufficient_quota",
  };
  const tooLong = {
    message: "Too many tokens",
    type: "invalid_request_error",
    param: "messages",
    code: "context_length_exceeded",
  };
  const kinds: [string, number, unknown, object][] = [
    ["an error", 429, { error: quota }, quota],
    ["an error about a field", 400, { error: tooLong }, tooLong],
    [
      "an error at the top level",
      400,
      { object: "error", ...tooLong, code: 400 },
      { ...tooLong, code: 400 },
    ],
    [
      "an error with only a message",
      429,
      { error: { message: "Slow down" } },
      {
        message: "Slow down",
        type: "rate_limit_error",
        param: null,
        code: null,
      },
    ],
    [
      "plain text",
      401,
      "No key",
      {
        message: "No key",
        type: "authentication_error",
        param: null,
        code: null,
      },
    ],
  ];

  for (const [name, status, body, expected] of kinds) {
    for (const stream of [false, true]) {
      it(`gives OpenAI clients the details of ${name}, stream: ${stream}`, async () => {
        answers = { openai: { status, body } };
        const reply = await ask("/v1/chat/completions", {
          ...routes["/v1/chat/completions"],
          stream,
        });
        expect(reply.status).to.equal(status);
        const { message, ...details } = reply.body.error;
        const { message: reason, ...wanted } = expected as { message: string };
        expect(details).to.deep.equal(wanted);
        expect(message).to.include(reason);
      });
    }
  }

  it("keeps the code on /v1/responses", async () => {
    answers = { openai: { status: 400, body: { error: tooLong } } };
    const { body } = await ask("/v1/responses", routes["/v1/responses"]);
    expect(body.error).to.include({
      code: "context_length_exceeded",
      param: "messages",
    });
  });

  it("keeps the error as text for Ollama clients", async () => {
    answers = { openai: { status: 400, body: { error: tooLong } } };
    const { body } = await ask("/api/chat", routes["/api/chat"]);
    expect(body.error).to.be.a("string").that.includes("Too many tokens");
  });

  for (const [path, body] of Object.entries(routes)) {
    it(`passes on Retry-After on ${path}`, async () => {
      answers = { openai: { status: 429, body: { error: quota } } };
      const reply = await ask(path, body);
      expect(reply.status).to.equal(429);
      expect(reply.retryAfter).to.equal(RETRY_AFTER);
    });
  }

  for (const name of ["qwen-429", "gpt-401-x", "rate limit"]) {
    it(`answers 404 for the unknown model "${name}"`, async () => {
      answers = {};
      const info = await ask(`/v1/models/${encodeURIComponent(name)}`);
      expect(info.status).to.equal(404);
      expect(info.body.error.message).to.equal(`Model not found: ${name}`);
      const show = await ask("/api/show", { model: name });
      expect(show.status).to.equal(404);
      expect(show.body.error).to.equal("Not Found");
    });
  }

  for (const status of [401, 403, 404, 429, 500]) {
    it(`passes on status ${status} of the model list`, async () => {
      answers = { openai: { status, body: { error: { code: "c" } } } };
      for (const path of ["/v1/models", "/v1/models/x", "/api/tags"]) {
        const reply = await ask(path);
        expect(reply.status, path).to.equal(status);
        expect(reply.retryAfter, path).to.equal(RETRY_AFTER);
      }
      const { body } = await ask("/v1/models");
      expect(body.error).to.include({ code: "c" });
      expect(body.error.message).to.be.a("string");
    });
  }

  it("tells whether the backend for the model list can be reached", async () => {
    answers = { openai: "ECONNREFUSED" };
    const refused = await ask("/v1/models");
    expect(refused.status).to.equal(503);
    expect(refused.body.error.message).to.match(
      /^Cannot connect to backend: .*ECONNREFUSED$/,
    );
    answers = { openai: "ECONNRESET" };
    expect((await ask("/v1/models")).status).to.equal(502);
  });

  it("passes on Ollama's status for /api/show", async () => {
    configService.getBackendMode = () => "ollama";
    answers = {
      ollama: { status: 404, body: { error: "model '500' not found" } },
    };
    expect((await ask("/api/show", { model: "500" })).status).to.equal(404);
  });

  describe("for a model it doesn't know, asked by an Ollama client", () => {
    const unknown = {
      status: 400,
      body: { error: { message: "gpt-4oo is not a valid model ID" } },
    };

    async function reasonIf(ollama: Answer): Promise<string> {
      answers = { openai: unknown, ollama };
      const { body } = await ask("/api/chat", routes["/api/chat"]);
      return body.error;
    }

    it("reports the first error if Ollama doesn't know it either", async () => {
      const notFound = { error: "model 'gpt-4oo' not found" };
      expect(await reasonIf({ status: 404, body: notFound })).to.include(
        "not a valid model ID",
      );
    });

    it("reports the first error if Ollama isn't running", async () => {
      expect(await reasonIf("ECONNREFUSED")).to.include("not a valid model ID");
    });

    it("reports Ollama's error if it has the model", async () => {
      const reason = "this model does not support images";
      expect(
        await reasonIf({ status: 400, body: { error: reason } }),
      ).to.include(reason);
    });
  });
});
