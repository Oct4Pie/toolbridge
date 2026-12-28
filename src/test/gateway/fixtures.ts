import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

import { createGateway } from "../../gateway/app.js";

import type { GatewaySettings } from "../../gateway/settings.js";
import type { AddressInfo } from "node:net";

export const local = {
  databaseUrl:
    process.env["GATEWAY_TEST_DATABASE_URL"] ??
    "postgres://toolbridge:local-dev@127.0.0.1:57432/toolbridge",
  redisUrl: process.env["GATEWAY_TEST_REDIS_URL"] ?? "redis://127.0.0.1:56379",
  dynamoEndpoint:
    process.env["GATEWAY_TEST_DDB_ENDPOINT"] ?? "http://127.0.0.1:58000",
};
export const original = {
  model: "demo",
  messages: [{ role: "user", content: "hello" }],
};

export async function listen(server: Server, port = 0): Promise<string> {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export async function stop(server: Server): Promise<void> {
  if (!server.listening) return;
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

export async function eventually<T>(
  operation: () => Promise<T>,
  accepts: (result: T) => boolean,
): Promise<T> {
  for (let i = 0; i < 80; i++) {
    const value = await operation();
    if (accepts(value)) return value;
    await delay(30);
  }
  throw new Error("Condition did not become true");
}

type Mode =
  | "healthy"
  | "hang"
  | "disconnect"
  | "unfinished-terminal"
  | "eof"
  | "idle"
  | "empty"
  | "bad-json"
  | "bad-shape"
  | number;
function ollamaReply(res: ServerResponse, body: Record<string, unknown>): void {
  const message = { role: "assistant", content: "ollama primary" };
  const terminal = {
    model: body["model"],
    created_at: "2026-01-01T00:00:00Z",
    done: true,
    done_reason: "stop",
    message,
    prompt_eval_count: 17,
    eval_count: 5,
  };
  if (body["stream"] !== true) {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(terminal));
    return;
  }
  res.setHeader("Content-Type", "application/x-ndjson");
  res.write(
    JSON.stringify({
      ...terminal,
      done: false,
      prompt_eval_count: undefined,
      eval_count: undefined,
    }) + "\n",
  );
  res.end(
    JSON.stringify({ ...terminal, message: { ...message, content: "" } }) +
      "\n",
  );
}

export function mock(name: string, format = "openai") {
  const state = {
    calls: 0,
    closedStreams: 0,
    mode: "healthy" as Mode,
    promptTokens: 17,
    /** What the model writes, if not the usual text. */
    reply: undefined as string | undefined,
    lastBody: {} as Record<string, unknown>,
    auth: undefined as string | undefined,
    traceparent: undefined as string | undefined,
    clientKey: undefined as string | string[] | undefined,
  };
  const server = createServer((req, res) => {
    let data = "";
    req.setEncoding("utf8").on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => {
      state.calls++;
      state.auth = req.headers.authorization;
      state.traceparent = req.headers["traceparent"]?.toString();
      state.clientKey = req.headers["x-api-key"];
      state.lastBody = JSON.parse(data);
      const mode = state.mode;
      if (mode === "hang") return;
      if (mode === "bad-json" || typeof mode === "number") {
        res.setHeader("Content-Type", "application/json");
        res.statusCode = typeof mode === "number" ? mode : 200;
        res.end("private fixture detail");
        return;
      }
      if (mode === "bad-shape") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify(
            format === "ollama" ? { message: true } : { choices: [{}] },
          ),
        );
        return;
      }
      if (format === "ollama") {
        ollamaReply(res, state.lastBody);
        return;
      }
      const usage = {
        prompt_tokens: state.promptTokens,
        completion_tokens: 5,
        total_tokens: state.promptTokens + 5,
      };
      const id = "chatcmpl-test";
      const model = state.lastBody["model"];
      const content =
        state.reply ??
        (state.lastBody["tools"] || data.includes("weather")
          ? "<toolbridge_calls><weather><city>Paris</city></weather></toolbridge_calls>"
          : name);
      res.setHeader("Content-Type", "application/json");
      if (state.lastBody["stream"] !== true) {
        res.end(
          JSON.stringify({
            id,
            model,
            object: "chat.completion",
            created: 1,
            usage,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content },
                finish_reason: "stop",
              },
            ],
          }),
        );
        return;
      }
      res.setHeader("Content-Type", "text/event-stream");
      const frame = (choices: unknown[], reported?: typeof usage) =>
        `data: ${JSON.stringify({
          id,
          model,
          object: "chat.completion.chunk",
          created: 1,
          choices,
          usage: reported,
        })}\n\n`;
      if (mode === "empty") {
        res.end();
        return;
      }
      res.write(
        frame([
          {
            index: 0,
            delta: { role: "assistant", content },
            finish_reason: null,
          },
        ]),
      );
      if (mode === "idle") {
        res.once("close", () => {
          state.closedStreams++;
        });
        return;
      }
      setTimeout(() => {
        if (mode === "disconnect") {
          res.destroy();
          return;
        }
        if (mode === "unfinished-terminal") {
          res.end("data: [DONE]\n");
          return;
        }
        if (mode === "eof") {
          res.end();
          return;
        }
        res.end(
          frame([{ index: 0, delta: {}, finish_reason: "stop" }]) +
            frame([], usage) +
            "data: [DONE]\n\n",
        );
      }, 40);
    });
  });
  return { server, state };
}

export async function launch(settings: GatewaySettings) {
  const gateway = createGateway(settings);
  const server = createServer(gateway.app);
  const base = await listen(server);
  return {
    base,
    async close() {
      await stop(server);
      await gateway.close();
    },
  };
}

export function call(
  base: string,
  key: string,
  body: object = original,
  path = "/v1/chat/completions",
): Promise<Response> {
  return fetch(base + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(body),
  });
}

export async function responseText(response: Response): Promise<string> {
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json();
  return body.choices[0].message.content;
}
