import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { Readable } from "node:stream";

import { FORMAT_OLLAMA, FORMAT_OPENAI } from "../../handlers/formatDetector.js";
import { setupStreamHandler } from "../../handlers/streamingHandler.js";

import type { OpenAITool, RequestFormat } from "../../types/index.js";
import type { Response } from "express";

class MockResponse extends EventEmitter {
  headersSent = false;
  writableEnded = false;
  statusCode = 200;
  body = "";

  setHeader(): void {}

  write(chunk: string): boolean {
    this.headersSent = true;
    this.body += chunk;
    return true;
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  json(value: unknown): void {
    this.write(JSON.stringify(value));
    this.end();
  }

  end(): void {
    this.writableEnded = true;
    this.emit("finish");
  }
}

interface Line {
  error?: string | { message: string };
  choices?: {
    delta: { content?: string; tool_calls?: unknown[] };
    finish_reason: string | null;
  }[];
  message?: { content?: string; tool_calls?: unknown[] };
  done?: boolean;
}

interface Reply {
  status: number;
  text: string;
  calls: number;
  /** The last line, if it is an error. */
  error: string | undefined;
  /** Whether the reply ends as a complete one. */
  complete: boolean;
}

const tools: OpenAITool[] = [
  {
    type: "function",
    function: {
      name: "get_weather",
      parameters: { type: "object", properties: { city: { type: "string" } } },
    },
  },
];

const chunk = (delta: object, finish: string | null = null): string =>
  `data: ${JSON.stringify({
    id: "c",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;

const textChunk = (backend: RequestFormat, content: string): string =>
  backend === FORMAT_OPENAI
    ? chunk({ content })
    : `${JSON.stringify({ model: "m", message: { role: "assistant", content }, done: false })}\n`;

const dropped = Object.assign(new Error("aborted"), { code: "ECONNRESET" });

async function read(
  client: RequestFormat,
  backend: RequestFormat,
  pieces: string[],
  failure: Error | null,
): Promise<Reply> {
  const source = Readable.from(
    (async function* () {
      yield* pieces;
      if (failure) {
        throw failure;
      }
    })(),
  );
  const res = new MockResponse();
  const finished = once(res, "finish");
  setupStreamHandler(
    source,
    res as unknown as Response,
    client,
    backend,
    tools,
  );
  await finished;
  const data = res.body
    .split("\n")
    .map((line) => line.replace(/^data: /, "").trim())
    .filter((line) => line !== "");
  const lines = data
    .filter((line) => line !== "[DONE]")
    .map((line) => JSON.parse(line) as Line);
  const messages = lines.map(
    (line) => line.choices?.[0]?.delta ?? line.message ?? {},
  );
  const error = data.at(-1) === "[DONE]" ? undefined : lines.at(-1)?.error;
  return {
    status: res.statusCode,
    text: messages.map((message) => message.content ?? "").join(""),
    calls: messages.flatMap((message) => message.tool_calls ?? []).length,
    error: typeof error === "string" ? error : error?.message,
    complete:
      data.at(-1) === "[DONE]" || lines.some((line) => line.done === true),
  };
}

const call =
  "<toolbridge_calls><get_weather><city>Paris</city></get_weather></toolbridge_calls>";

describe("A backend that stops in the middle of a reply", () => {
  for (const backend of [FORMAT_OPENAI, FORMAT_OLLAMA] as const) {
    for (const client of [FORMAT_OPENAI, FORMAT_OLLAMA] as const) {
      describe(`from ${backend} to ${client}`, () => {
        const write = (content: string) => textChunk(backend, content);

        it("gives an error after the text if the connection drops", async () => {
          assert.deepEqual(
            await read(client, backend, [write("Hel"), write("lo")], dropped),
            {
              status: 200,
              text: "Hello",
              calls: 0,
              error: "Stream error from backend: ECONNRESET aborted",
              complete: false,
            },
          );
        });

        it("gives an error after the text if the reply just ends", async () => {
          assert.deepEqual(await read(client, backend, [write("Hel")], null), {
            status: 200,
            text: "Hel",
            calls: 0,
            error: "Backend stream ended before completion",
            complete: false,
          });
        });

        it("passes on the text that was held back", async () => {
          const pieces = [write("Use "), write("a <tool")];
          for (const failure of [dropped, null]) {
            const reply = await read(client, backend, pieces, failure);
            assert.equal(reply.text, "Use a <tool");
            assert.ok(reply.error);
          }
        });

        it("doesn't run a call that is cut off", async () => {
          const pieces = [write("Hi "), write(call.slice(0, 45))];
          for (const failure of [dropped, null]) {
            const reply = await read(client, backend, pieces, failure);
            assert.equal(reply.calls, 0);
            assert.ok(reply.error);
          }
        });

        it("gives an error after a call too", async () => {
          const reply = await read(client, backend, [write(call)], dropped);
          assert.equal(reply.calls, 1);
          assert.ok(reply.error);
          assert.equal(reply.complete, false);
        });

        it("answers with status 500 if nothing was sent yet", async () => {
          const reply = await read(client, backend, [], dropped);
          assert.equal(reply.status, 500);
          assert.match(reply.error ?? "", /ECONNRESET aborted/);
        });
      });
    }
  }
});

describe("A complete reply from an OpenAI backend", () => {
  for (const client of [FORMAT_OPENAI, FORMAT_OLLAMA] as const) {
    for (const [name, end, failure] of [
      ["without [DONE]", chunk({}, "stop"), null],
      ["without a finish reason", "data: [DONE]\n\n", null],
      ["without a line break after [DONE]", "data: [DONE]", null],
      ["with a connection that drops after it", chunk({}, "stop"), dropped],
    ] as const) {
      it(`has no error ${name}, to ${client}`, async () => {
        const pieces = [chunk({ content: "Hello" }), end];
        assert.deepEqual(await read(client, FORMAT_OPENAI, pieces, failure), {
          status: 200,
          text: "Hello",
          calls: 0,
          error: undefined,
          complete: true,
        });
      });
    }
  }
});
