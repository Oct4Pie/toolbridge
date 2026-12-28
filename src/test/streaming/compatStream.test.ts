import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers";
import { Readable } from "stream";

import { expect } from "chai";
import { describe, it } from "mocha";

import { FORMAT_OLLAMA, FORMAT_OPENAI } from "../../handlers/formatDetector.js";
import { setupStreamHandler } from "../../handlers/streamingHandler.js";

import type { RequestFormat, OpenAITool } from "../../types/index.js";
import type { Response } from "express";

class MockResponse extends EventEmitter {
  private readonly chunks: string[] = [];
  public headersSent = false;
  public writableEnded = false;
  public writableNeedDrain = false;

  write(chunk: string): boolean {
    this.headersSent = true;
    this.chunks.push(chunk);
    return true;
  }

  end(): void {
    this.writableEnded = true;
    this.emit("finish");
  }

  setHeader(): void {}
  status(): this {
    return this;
  }
  json(): this {
    return this;
  }

  get content(): string {
    return this.chunks.join("");
  }
}

interface RunOptions {
  tools?: OpenAITool[];
  includeUsage?: boolean;
}

function run(
  pieces: string[],
  clientFormat: RequestFormat,
  backendFormat: RequestFormat,
  options: RunOptions = {},
): Promise<string> {
  const res = new MockResponse();
  const done = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`stream did not finish; got: ${res.content}`)),
      2000,
    );
    res.on("finish", () => {
      clearTimeout(timer);
      setImmediate(() => resolve(res.content));
    });
  });
  setupStreamHandler(
    Readable.from(pieces.map((p) => Buffer.from(p))),
    res as unknown as Response,
    clientFormat,
    backendFormat,
    options.tools ?? [],
    options.includeUsage ? { include_usage: true } : undefined,
  );
  return done;
}

type Json = Record<string, unknown>;

const sse = (chunk: Json): string => `data: ${JSON.stringify(chunk)}\n\n`;
const DONE = "data: [DONE]\n\n";
const ndjson = (chunk: Json): string => `${JSON.stringify(chunk)}\n`;

const delta = (d: Json, finish: string | null = null): string =>
  sse({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: d, finish_reason: finish }],
  });

const ollama = (message: Json, extra: Json = {}): string =>
  ndjson({
    model: "m",
    created_at: "2026-01-01T00:00:00Z",
    message: { role: "assistant", content: "", ...message },
    done: false,
    ...extra,
  });

const sseChunks = (out: string): Json[] =>
  out
    .split("\n")
    .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice(6)) as Json);

const lines = (out: string): Json[] =>
  out
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line) as Json);

const deltas = (out: string): Json[] =>
  sseChunks(out).flatMap((c) =>
    ((c["choices"] as Json[] | undefined) ?? []).map(
      (ch) => ch["delta"] as Json,
    ),
  );

const field = (out: string, key: string): string =>
  deltas(out)
    .map((d) => (typeof d?.[key] === "string" ? d[key] : ""))
    .join("");

const tools: OpenAITool[] = [
  {
    type: "function",
    function: {
      name: "search",
      parameters: { type: "object", properties: { q: { type: "string" } } },
    },
  },
];

describe("Reasoning across formats", () => {
  it("sends Ollama thinking to OpenAI clients as reasoning_content", async () => {
    const out = await run(
      [
        ollama({ thinking: "hmm" }),
        ollama({ content: "Hi" }),
        ollama({}, { done: true, done_reason: "stop" }),
      ],
      FORMAT_OPENAI,
      FORMAT_OLLAMA,
    );
    expect(field(out, "reasoning_content")).to.equal("hmm");
    expect(field(out, "content")).to.equal("Hi");
  });

  it("keeps thinking out of content when tools are known", async () => {
    const out = await run(
      [
        ollama({ thinking: "plan" }),
        ollama({ content: "Done" }),
        ollama({}, { done: true }),
      ],
      FORMAT_OPENAI,
      FORMAT_OLLAMA,
      { tools },
    );
    expect(field(out, "reasoning_content")).to.equal("plan");
    expect(field(out, "content")).to.equal("Done");
  });

  it("sends OpenAI-style reasoning to Ollama clients as thinking", async () => {
    const out = await run(
      [
        delta({ role: "assistant", reasoning: "a" }),
        delta({ reasoning_content: "b" }),
        delta({ content: "ok" }),
        delta({}, "stop"),
        DONE,
      ],
      FORMAT_OLLAMA,
      FORMAT_OPENAI,
    );
    const messages = lines(out).map((l) => l["message"] as Json | undefined);
    expect(messages.map((m) => m?.["thinking"] ?? "").join("")).to.equal("ab");
    expect(messages.map((m) => m?.["content"] ?? "").join("")).to.equal("ok");
  });
});

describe("A call that the backend sends as text and as a native call", () => {
  const text =
    '<toolbridge_calls>{"name": "search", "arguments": {"q": "x"}}</toolbridge_calls>';
  const args = { q: "x" };
  const backends = {
    [FORMAT_OLLAMA]: [
      ollama({ content: text }),
      ollama({
        tool_calls: [{ function: { name: "search", arguments: args } }],
      }),
      ollama({}, { done: true, done_reason: "stop" }),
    ],
    [FORMAT_OPENAI]: [
      delta({ content: text }),
      delta({
        tool_calls: [
          {
            index: 0,
            id: "a",
            type: "function",
            function: { name: "search", arguments: JSON.stringify(args) },
          },
        ],
      }),
      delta({}, "tool_calls"),
      DONE,
    ],
  };
  for (const client of [FORMAT_OPENAI, FORMAT_OLLAMA] as const) {
    for (const backend of [FORMAT_OPENAI, FORMAT_OLLAMA] as const) {
      it(`arrives once, from ${backend} to ${client}`, async () => {
        const out = await run(backends[backend] ?? [], client, backend, {
          tools,
        });
        expect(out.split('"search"').length - 1).to.equal(1);
      });
    }
  }
});

describe("Finish reasons and usage across formats", () => {
  it("maps Ollama done_reason length to finish_reason length", async () => {
    const out = await run(
      [
        ollama({ content: "cut" }),
        ollama({}, { done: true, done_reason: "length", eval_count: 3 }),
      ],
      FORMAT_OPENAI,
      FORMAT_OLLAMA,
    );
    const finishes = sseChunks(out).flatMap((c) =>
      (c["choices"] as Json[]).map((ch) => ch["finish_reason"]),
    );
    expect(finishes).to.include("length");
  });

  it("sends one finish_reason after native Ollama tool calls", async () => {
    const out = await run(
      [
        ollama({
          tool_calls: [{ function: { name: "search", arguments: { q: "x" } } }],
        }),
        ollama({}, { done: true, done_reason: "stop", eval_count: 4 }),
      ],
      FORMAT_OPENAI,
      FORMAT_OLLAMA,
      { tools },
    );
    const finishes = sseChunks(out)
      .flatMap((c) => (c["choices"] as Json[]).map((ch) => ch["finish_reason"]))
      .filter(Boolean);
    expect(finishes).to.deep.equal(["tool_calls"]);
  });

  it("maps OpenAI length and usage onto the Ollama done line", async () => {
    const out = await run(
      [
        delta({ content: "cut" }),
        delta({}, "length"),
        sse({
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "m",
          choices: [],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
        DONE,
      ],
      FORMAT_OLLAMA,
      FORMAT_OPENAI,
    );
    const done = lines(out).find((l) => l["done"] === true);
    expect(done).to.include({
      done_reason: "length",
      eval_count: 2,
      prompt_eval_count: 5,
    });
    expect(lines(out).filter((l) => l["done"] === true)).to.have.length(1);
  });

  it("forwards the backend usage chunk with details when tools are known", async () => {
    const usage = {
      prompt_tokens: 9,
      completion_tokens: 4,
      total_tokens: 13,
      prompt_tokens_details: { cached_tokens: 6 },
      completion_tokens_details: { reasoning_tokens: 2 },
    };
    const out = await run(
      [
        delta({ content: "hello" }),
        delta({}, "stop"),
        sse({
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "m",
          choices: [],
          usage,
        }),
        DONE,
      ],
      FORMAT_OPENAI,
      FORMAT_OPENAI,
      { tools, includeUsage: true },
    );
    const last = sseChunks(out).find((c) => c["usage"]);
    expect(last?.["usage"]).to.deep.equal(usage);
  });
});

describe("Mid-stream backend errors", () => {
  const routerError = sse({
    error: { message: "provider overloaded", code: 502 },
  });

  it("passes OpenRouter error chunks to OpenAI clients and stops", async () => {
    const out = await run(
      [delta({ content: "par" }), routerError, delta({ content: "never" })],
      FORMAT_OPENAI,
      FORMAT_OPENAI,
    );
    const last = sseChunks(out).at(-1);
    expect(last?.["error"]).to.deep.include({ message: "provider overloaded" });
    expect(out).to.not.contain("never");
    expect(out).to.not.contain("[DONE]");
  });

  it("turns an OpenAI-side error into an Ollama error line", async () => {
    const out = await run(
      [delta({ content: "par" }), routerError],
      FORMAT_OLLAMA,
      FORMAT_OPENAI,
    );
    const last = lines(out).at(-1);
    expect(last).to.deep.equal({ error: "provider overloaded" });
    expect(lines(out).some((l) => l["done"] === true)).to.equal(false);
  });

  it("turns an Ollama error line into an OpenAI error chunk", async () => {
    const out = await run(
      [ollama({ content: "par" }), ndjson({ error: "model crashed" })],
      FORMAT_OPENAI,
      FORMAT_OLLAMA,
    );
    const last = sseChunks(out).at(-1);
    expect(last?.["error"]).to.deep.include({ message: "model crashed" });
    expect(out).to.not.contain("[DONE]");
  });

  it("reports an Ollama stream cut off before done to Ollama clients", async () => {
    const out = await run(
      [ollama({ content: "par" })],
      FORMAT_OLLAMA,
      FORMAT_OLLAMA,
    );
    const last = lines(out).at(-1);
    expect(last?.["error"]).to.match(/ended before completion/);
    expect(lines(out).some((l) => l["done"] === true)).to.equal(false);
  });

  it("forwards Ollama error lines to Ollama clients", async () => {
    const out = await run(
      [ndjson({ error: "out of memory" })],
      FORMAT_OLLAMA,
      FORMAT_OLLAMA,
    );
    expect(lines(out)).to.deep.equal([{ error: "out of memory" }]);
  });
});

describe("Tool call deltas without index", () => {
  const geminiCall = (id: string, name: string): string =>
    delta({
      tool_calls: [
        {
          id,
          type: "function",
          function: { name, arguments: "{}" },
        },
      ],
    });

  it("gives each Gemini-style call its own index for OpenAI clients", async () => {
    const out = await run(
      [
        geminiCall("a", "one"),
        geminiCall("b", "two"),
        delta({}, "tool_calls"),
        DONE,
      ],
      FORMAT_OPENAI,
      FORMAT_OPENAI,
    );
    const indexes = deltas(out)
      .flatMap((d) => (d["tool_calls"] as Json[] | undefined) ?? [])
      .map((call) => call["index"]);
    expect(indexes).to.deep.equal([0, 1]);
  });

  it("keeps both calls for Ollama clients", async () => {
    const out = await run(
      [
        geminiCall("a", "one"),
        geminiCall("b", "two"),
        delta({}, "tool_calls"),
        DONE,
      ],
      FORMAT_OLLAMA,
      FORMAT_OPENAI,
    );
    const calls = lines(out).flatMap(
      (l) =>
        ((l["message"] as Json | undefined)?.["tool_calls"] as Json[]) ?? [],
    );
    expect(calls.map((c) => (c["function"] as Json)["name"])).to.deep.equal([
      "one",
      "two",
    ]);
  });
});
