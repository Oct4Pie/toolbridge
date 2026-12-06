import { EventEmitter } from "events";
import { Readable } from "stream";

import { expect } from "chai";
import { describe, it } from "mocha";

import { FORMAT_OLLAMA, FORMAT_OPENAI } from "../../handlers/formatDetector.js";
import { OpenAISSEStreamProcessor } from "../../handlers/stream/processors/OpenAISSEStreamProcessor.js";
import { setupStreamHandler } from "../../handlers/streamingHandler.js";

import type { OpenAITool, RequestFormat } from "../../types/index.js";
import type { Response } from "express";

class MockResponse extends EventEmitter {
  public readonly chunks: string[] = [];
  public writableEnded = false;
  write(chunk: string): boolean {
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

const tools: OpenAITool[] = [
  {
    type: "function",
    function: {
      name: "search",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "run_code",
      parameters: { type: "object", properties: {} },
    },
  },
];

const PROSE = "Let me check both. ";
const WRAPPER =
  "<toolbridge_calls><search><query>cats</query></search><run_code><code>1+1</code></run_code></toolbridge_calls>";

const sse = (content: string): string =>
  `data: ${JSON.stringify({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  })}\n\n`;

const ollamaLine = (content: string, done = false): string =>
  `${JSON.stringify({
    model: "m",
    created_at: "2024-01-01T00:00:00Z",
    message: { role: "assistant", content },
    done,
    ...(done ? { done_reason: "stop" } : {}),
  })}\n`;

interface Choice {
  delta?: {
    content?: string | null;
    tool_calls?: Array<{
      index: number;
      function: { name: string; arguments: string };
    }>;
  };
  finish_reason?: string | null;
}

const parseSSE = (out: string): Choice[] =>
  out
    .split("\n")
    .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
    .map(
      (line) =>
        (JSON.parse(line.slice(6)) as { choices?: Choice[] }).choices?.[0],
    )
    .filter((c): c is Choice => c !== undefined);

const assertOpenAIToolCalls = (out: string): void => {
  const choices = parseSSE(out);
  const text = choices.map((c) => c.delta?.content ?? "").join("");
  expect(text).to.equal(PROSE);

  const calls = choices.flatMap((c) => c.delta?.tool_calls ?? []);
  expect(calls.map((c) => c.index)).to.deep.equal([0, 1]);
  expect(calls.map((c) => c.function.name)).to.deep.equal([
    "search",
    "run_code",
  ]);
  expect(JSON.parse(calls[1]?.function.arguments ?? "{}")).to.deep.equal({
    code: "1+1",
  });

  const finishes = choices.map((c) => c.finish_reason).filter(Boolean);
  expect(finishes).to.deep.equal(["tool_calls"]);

  const firstCall = choices.findIndex((c) => c.delta?.tool_calls);
  const lastText = choices
    .map((c) => Boolean(c.delta?.content))
    .lastIndexOf(true);
  expect(lastText).to.be.lessThan(firstCall);
};

function run(
  pieces: string[],
  client: RequestFormat,
  backend: RequestFormat,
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
  const source = Readable.from(
    pieces.map((p) => Buffer.from(p)),
    { objectMode: false },
  );
  setupStreamHandler(
    source,
    res as unknown as Response,
    client,
    backend,
    tools,
  );
  return done;
}

describe("Several calls in one wrapper", () => {
  it("OpenAI SSE: emits every call after the prose, with one finish_reason", () => {
    const res = new MockResponse();
    const processor = new OpenAISSEStreamProcessor(res as unknown as Response);
    processor.setTools(tools);
    processor.processChunk(sse(PROSE + WRAPPER));
    processor.processChunk(sse(" trailing"));
    processor.processChunk(
      `data: ${JSON.stringify({
        id: "c1",
        object: "chat.completion.chunk",
        created: 1,
        model: "m",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}\n\n`,
    );
    processor.processChunk("data: [DONE]\n\n");
    assertOpenAIToolCalls(res.content);
  });

  it("OpenAI SSE: works when the wrapper is split across chunks", () => {
    const res = new MockResponse();
    const processor = new OpenAISSEStreamProcessor(res as unknown as Response);
    processor.setTools(tools);
    const text = PROSE + WRAPPER;
    for (let i = 0; i < text.length; i += 7) {
      processor.processChunk(sse(text.slice(i, i + 7)));
    }
    processor.processChunk("data: [DONE]\n\n");
    assertOpenAIToolCalls(res.content);
  });

  it("OpenAI SSE: emits the calls of a wrapper left unclosed at stream end", () => {
    const res = new MockResponse();
    const processor = new OpenAISSEStreamProcessor(res as unknown as Response);
    processor.setTools(tools);
    processor.processChunk(
      sse(PROSE + WRAPPER.replace("</toolbridge_calls>", "")),
    );
    processor.processChunk("data: [DONE]\n\n");
    assertOpenAIToolCalls(res.content);
  });

  it("Ollama backend -> OpenAI client: emits every call with one finish_reason", async () => {
    const out = await run(
      [ollamaLine(PROSE) + ollamaLine(WRAPPER) + ollamaLine("", true)],
      FORMAT_OPENAI,
      FORMAT_OLLAMA,
    );
    assertOpenAIToolCalls(out);
  });

  it("OpenAI backend -> Ollama client: puts every call in tool_calls", async () => {
    const out = await run(
      [sse(PROSE) + sse(WRAPPER) + "data: [DONE]\n\n"],
      FORMAT_OLLAMA,
      FORMAT_OPENAI,
    );
    const lines = out
      .split("\n")
      .filter((l) => l.trim().startsWith("{"))
      .map(
        (l) =>
          JSON.parse(l) as {
            tool_calls?: unknown[];
            message?: { tool_calls?: Array<{ function: { name: string } }> };
          },
      );
    const calls = lines.flatMap(
      (l) =>
        (l.message?.tool_calls ?? l.tool_calls ?? []) as Array<{
          function: { name: string };
        }>,
    );
    expect(calls.map((c) => c.function.name)).to.deep.equal([
      "search",
      "run_code",
    ]);
  });
});
