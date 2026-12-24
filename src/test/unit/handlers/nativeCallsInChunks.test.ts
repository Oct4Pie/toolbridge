import assert from "node:assert/strict";
import { PassThrough } from "node:stream";

import { setupStreamHandler } from "../../../handlers/streamingHandler.js";

import type { OpenAIStreamChunk, OpenAITool } from "../../../types/index.js";
import type { Response } from "express";

const TOOLS: OpenAITool[] = ["read", "list"].map((name) => ({
  type: "function",
  function: { name, parameters: { type: "object", properties: {} } },
}));

const call = (name: string, path: string, more: object = {}): object => ({
  function: { name, arguments: { path } },
  ...more,
});

const reply = (message: object, more: object = {}): object => ({
  model: "m",
  created_at: "2026-01-01T00:00:00Z",
  message: { role: "assistant", content: "", ...message },
  done: false,
  ...more,
});
const DONE = reply({}, { done: true, done_reason: "stop", eval_count: 4 });

/** What an OpenAI client gets for the lines of an Ollama backend. */
async function received(
  lines: object[],
  tools: OpenAITool[] = TOOLS,
): Promise<OpenAIStreamChunk[]> {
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
  setupStreamHandler(source, res, "openai", "ollama", tools);
  source.end(lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  await ended;
  return output
    .split("\n")
    .filter((row) => row.startsWith("data: {"))
    .map((row) => JSON.parse(row.slice(6)) as OpenAIStreamChunk);
}

/** Joins the pieces by index, as OpenAI clients do. */
function joined(chunks: OpenAIStreamChunk[]): string[] {
  const calls: Array<{ ids: Set<string>; name: string; args: string }> = [];
  for (const piece of chunks.flatMap(
    (chunk) => chunk.choices[0]?.delta.tool_calls ?? [],
  )) {
    const entry = (calls[piece.index ?? -1] ??= {
      ids: new Set(),
      name: "",
      args: "",
    });
    if (piece.id) {
      entry.ids.add(piece.id);
    }
    entry.name += piece.function?.name ?? "";
    entry.args += piece.function?.arguments ?? "";
  }
  for (const entry of calls) {
    assert.equal(entry.ids.size, 1, "a call needs one id");
  }
  return calls.map(({ name, args }) => `${name}(${args})`);
}

const finishes = (chunks: OpenAIStreamChunk[]): Array<string | undefined> =>
  chunks.flatMap((chunk, at) =>
    chunk.choices[0]?.finish_reason
      ? [
          chunks
            .slice(at + 1)
            .some((later) => later.choices[0]?.delta.tool_calls)
            ? "before a call"
            : chunk.choices[0].finish_reason,
        ]
      : [],
  );

const A = 'read({"path":"a"})';
const B = 'read({"path":"b"})';
const C = 'list({"path":"c"})';

describe("native calls from an Ollama backend, for an OpenAI client", () => {
  const cases: Array<[string, object[], string[]]> = [
    [
      "one per chunk",
      [
        reply({ tool_calls: [call("read", "a")] }),
        reply({ tool_calls: [call("read", "b")] }),
        reply({ tool_calls: [call("list", "c")] }),
        DONE,
      ],
      [A, B, C],
    ],
    [
      "one per chunk, with Ollama's own ids",
      [
        reply({ tool_calls: [call("read", "a", { id: "call_1" })] }),
        reply({ tool_calls: [call("read", "b", { id: "call_2" })] }),
        DONE,
      ],
      [A, B],
    ],
    [
      "two in one chunk and one in the next",
      [
        reply({ tool_calls: [call("read", "a"), call("read", "b")] }),
        reply({ tool_calls: [call("list", "c")] }),
        DONE,
      ],
      [A, B, C],
    ],
    [
      "with text and thinking between them",
      [
        reply({ content: "Reading. " }),
        reply({ tool_calls: [call("read", "a")] }),
        reply({ thinking: "Now the folder." }),
        reply({ content: "Listing. " }),
        reply({ tool_calls: [call("list", "c")] }),
        DONE,
      ],
      [A, C],
    ],
    [
      "the last one in the done line",
      [
        reply({ tool_calls: [call("read", "a")] }),
        reply(
          { tool_calls: [call("list", "c")] },
          { done: true, done_reason: "stop" },
        ),
      ],
      [A, C],
    ],
  ];

  for (const [name, lines, expected] of cases) {
    it(`keeps them apart: ${name}`, async () => {
      assert.deepEqual(joined(await received(lines)), expected);
    });

    it(`sends finish_reason once, after the last call: ${name}`, async () => {
      assert.deepEqual(finishes(await received(lines)), ["tool_calls"]);
    });
  }

  it("keeps them apart when the request has no tools", async () => {
    const chunks = await received(cases[0]?.[1] ?? [], []);
    assert.deepEqual(joined(chunks), [A, B, C]);
    assert.deepEqual(finishes(chunks), ["tool_calls"]);
  });

  it("says so when the reply was cut off by the token limit", async () => {
    const chunks = await received([
      reply({ tool_calls: [call("read", "a")] }),
      reply({}, { done: true, done_reason: "length" }),
    ]);
    assert.deepEqual(finishes(chunks), ["length"]);
  });

  it("still ends a reply without calls with stop", async () => {
    const chunks = await received([reply({ content: "Hello" }), DONE]);
    assert.deepEqual(finishes(chunks), ["stop"]);
  });
});
