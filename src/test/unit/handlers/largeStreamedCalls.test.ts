import assert from "node:assert/strict";
import { PassThrough } from "node:stream";

import { setupStreamHandler } from "../../../handlers/streamingHandler.js";

import type { OpenAITool, RequestFormat } from "../../../types/index.js";
import type { Response } from "express";

const TOOLS: OpenAITool[] = [
  {
    type: "function",
    function: {
      name: "write",
      parameters: {
        type: "object",
        properties: { content: { type: "string" } },
      },
    },
  },
];

interface Chunk {
  error?: { message?: string } | string;
  choices?: Array<{ delta?: Message }>;
  message?: Message;
}

interface Message {
  content?: string | null;
  tool_calls?: Array<{ function: { arguments?: unknown } }>;
}

async function stream(
  client: RequestFormat,
  backend: RequestFormat,
  reply: string,
  pieceSize = 50,
): Promise<{ text: string; call: unknown; error: string; stopped: boolean }> {
  const source = new PassThrough();
  const sink = new PassThrough();
  let output = "";
  sink.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const res = Object.assign(sink, {
    setHeader: () => res,
    flushHeaders: () => undefined,
    headersSent: false,
  }) as unknown as Response;
  const ended = new Promise((resolve) => sink.on("end", resolve));
  setupStreamHandler(source, res, client, backend, TOOLS);

  const line = (content: string, done: boolean): string =>
    backend === "openai"
      ? `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: done ? {} : { content }, finish_reason: done ? "stop" : null }] })}\n\n`
      : `${JSON.stringify({ model: "m", created_at: "2026-01-01T00:00:00Z", message: { role: "assistant", content }, done })}\n`;
  for (let at = 0; at < reply.length; at += pieceSize) {
    if (source.destroyed) {
      break;
    }
    if (!source.write(line(reply.slice(at, at + pieceSize), false))) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  source.end(line("", true) + (backend === "openai" ? "data: [DONE]\n\n" : ""));
  await ended;

  const chunks = output
    .split("\n")
    .map((row) => row.replace(/^data: /, ""))
    .filter((row) => row.startsWith("{"))
    .map((row) => JSON.parse(row) as Chunk);
  const messages = chunks.map(
    (chunk) => chunk.choices?.[0]?.delta ?? chunk.message ?? {},
  );
  const args = messages
    .flatMap((message) => message.tool_calls ?? [])
    .map((call) => call.function.arguments)
    .filter(Boolean);
  const error = chunks.find((chunk) => chunk.error)?.error;
  return {
    text: messages.map((message) => message.content ?? "").join(""),
    call: typeof args[0] === "string" ? JSON.parse(args.join("")) : args[0],
    error: typeof error === "string" ? error : (error?.message ?? ""),
    stopped: source.destroyed,
  };
}

const fileOf = (size: number): string =>
  "<p>The quick brown fox</p>\n".repeat(Math.ceil(size / 27)).slice(0, size);
const wrapped = (content: string): string =>
  `<toolbridge_calls><write><content>${content}</content></write></toolbridge_calls>`;

const FORMATS: RequestFormat[] = ["openai", "ollama"];

describe("Large streamed XML tool calls", () => {
  for (const client of FORMATS) {
    for (const backend of FORMATS) {
      describe(`${client} client, ${backend} backend`, () => {
        for (const kilobytes of [9, 11, 300]) {
          it(`passes a ${kilobytes} KB file on`, async () => {
            const content = fileOf(kilobytes * 1024);
            const result = await stream(client, backend, wrapped(content));
            assert.deepEqual(result.call, { content });
            assert.equal(result.text, "");
            assert.equal(result.error, "");
          });
        }

        it("passes a large call without the wrapper on", async () => {
          const content = fileOf(20 * 1024);
          const { call } = await stream(
            client,
            backend,
            `<write><content>${content}</content></write>`,
          );
          assert.deepEqual(call, { content });
        });

        it("finds a closing tag split anywhere", async () => {
          for (const pieceSize of [1, 2, 3, 7, 19]) {
            const { call } = await stream(
              client,
              backend,
              wrapped("some text"),
              pieceSize,
            );
            assert.deepEqual(call, { content: "some text" });
          }
        });

        it("passes a 5 MB file on", async () => {
          const content = fileOf(5 * 1024 * 1024);
          const { call, text } = await stream(
            client,
            backend,
            wrapped(content),
            4096,
          );
          assert.deepEqual(call, { content });
          assert.equal(text, "");
        });
      });
    }
  }

  it("passes a native call sent in one line on", async () => {
    const content = fileOf(2 * 1024 * 1024);
    const source = new PassThrough();
    const sink = new PassThrough();
    let output = "";
    sink.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    const res = Object.assign(sink, {
      setHeader: () => res,
      flushHeaders: () => undefined,
      headersSent: false,
    }) as unknown as Response;
    const ended = new Promise((resolve) => sink.on("end", resolve));
    setupStreamHandler(source, res, "openai", "ollama", TOOLS);
    const call = { function: { name: "write", arguments: { content } } };
    source.end(
      `${JSON.stringify({ model: "m", message: { role: "assistant", content: "", tool_calls: [call] }, done: false })}\n${JSON.stringify({ model: "m", message: { role: "assistant", content: "" }, done: true })}\n`,
    );
    await ended;
    assert.ok(
      output.includes(JSON.stringify(JSON.stringify({ content })).slice(1, -1)),
    );
  });
});
