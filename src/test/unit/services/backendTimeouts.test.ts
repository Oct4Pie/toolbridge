import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";

import axios, { AxiosError, AxiosHeaders, CanceledError } from "axios";
import express from "express";

import { config } from "../../../config.js";
import { messagesHandler } from "../../../handlers/adapters/messages.js";
import chatCompletionsHandler from "../../../handlers/chatHandler.js";
import ollamaGenerateHandler from "../../../handlers/ollamaGenerateHandler.js";
import { logger } from "../../../logging/index.js";
import { backendService } from "../../../services/backendService.js";

import type { AddressInfo } from "node:net";

const adapter = axios.defaults.adapter;

function restoreAdapter(): void {
  if (adapter) {
    axios.defaults.adapter = adapter;
  } else {
    delete axios.defaults.adapter;
  }
}

/** Sends a request that keeps failing, and returns how often it was sent. */
async function attempts(
  failure: { code?: string; status?: number },
  stream = false,
): Promise<{ sent: number; error: Error }> {
  let sent = 0;
  axios.defaults.adapter = async (request) => {
    sent++;
    throw new AxiosError(
      "Failed",
      failure.code,
      request,
      {},
      failure.status
        ? {
            config: request,
            data: { error: { message: "Failed" } },
            headers: new AxiosHeaders({ "retry-after": "0" }),
            status: failure.status,
            statusText: "Failed",
          }
        : undefined,
    );
  };
  try {
    await backendService.sendRequest({ model: "m" }, stream, "openai", "x");
  } catch (error: unknown) {
    return { sent, error: error as Error };
  }
  throw new Error("sendRequest did not fail");
}

describe("Backend timeouts", () => {
  const logError = logger.error;
  let logged = "";

  beforeEach(() => {
    logged = "";
    logger.error = (...args: unknown[]) => {
      logged += args.join(" ");
    };
  });

  afterEach(() => {
    logger.error = logError;
    restoreAdapter();
  });

  for (const [stream, setting] of [
    [false, "connectionTimeout"],
    [true, "streamConnectionTimeout"],
  ] as const) {
    it(`sends a request that ran into ${setting} once`, async () => {
      const { sent, error } = await attempts({ code: "ECONNABORTED" }, stream);
      assert.equal(sent, 1);
      const seconds = config.performance[setting] / 1000;
      assert.ok(error.message.includes(`within ${seconds} s (ECONNABORTED).`));
      assert.ok(logged.includes(`raise performance.${setting}`));
    });
  }

  for (const status of [504, 524]) {
    it(`sends a request once if it got a ${status}`, async () => {
      assert.equal((await attempts({ status })).sent, 1);
    });
  }

  it("still sends a request again after another server error", async () => {
    assert.equal((await attempts({ status: 503 })).sent, 3);
  });
});

describe("A client that leaves before the reply starts", () => {
  let server: Server;
  let base = "";

  before(async () => {
    const app = express();
    app.use(express.json());
    app.post(["/v1/chat/completions", "/api/chat"], chatCompletionsHandler);
    app.post("/v1/messages", messagesHandler);
    app.post("/api/generate", ollamaGenerateHandler);
    server = createServer(app).listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(restoreAdapter);

  after(() => {
    server.close();
    server.closeAllConnections();
  });

  for (const path of [
    "/v1/chat/completions",
    "/api/chat",
    "/v1/messages",
    "/api/generate",
  ]) {
    for (const stream of [true, false]) {
      it(`cancels the backend request: ${path}, ${stream ? "streamed" : "not streamed"}`, async () => {
        const client = new AbortController();
        let sent = 0;
        const cancelled = new Promise<void>((resolve) => {
          axios.defaults.adapter = (request) =>
            new Promise((_, reject) => {
              sent++;
              request.signal?.addEventListener?.("abort", () => {
                reject(new CanceledError());
                resolve();
              });
              client.abort();
            });
        });
        const reply = fetch(base + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "m",
            max_tokens: 5,
            stream,
            ...(path === "/api/generate"
              ? { prompt: "hi" }
              : { messages: [{ role: "user", content: "hi" }] }),
          }),
          signal: client.signal,
        });
        await assert.rejects(reply, { name: "AbortError" });
        await cancelled;
        assert.equal(sent, 1);
      });
    }
  }
});
