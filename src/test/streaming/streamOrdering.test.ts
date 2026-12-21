import { EventEmitter, once } from "node:events";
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
  public slow = false;

  write(chunk: string): boolean {
    if (this.writableEnded) {
      throw new Error("write after end");
    }
    this.headersSent = true;
    this.chunks.push(chunk);
    this.writableNeedDrain = this.slow;
    return !this.writableNeedDrain;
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

function run(
  pieces: string[],
  clientFormat: RequestFormat,
  backendFormat: RequestFormat,
  tools: OpenAITool[] = [],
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
    clientFormat,
    backendFormat,
    tools,
  );
  return done;
}

const openAIChunk = (content: string): string =>
  `data: ${JSON.stringify({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1,
    model: "test-model",
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  })}\n\n`;

const ollamaLine = (content: string, done = false): string =>
  `${JSON.stringify({
    model: "test-model",
    created_at: "2024-01-01T00:00:00Z",
    message: { role: "assistant", content },
    done,
  })}\n`;

const tools: OpenAITool[] = [
  {
    type: "function",
    function: {
      name: "search",
      parameters: { type: "object", properties: {} },
    },
  },
];

type NdjsonLine = {
  done?: boolean;
  response?: string;
  message?: { content?: string };
};

const ndjsonLines = (out: string): NdjsonLine[] =>
  out
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line) as NdjsonLine);

const sseData = (out: string): string[] =>
  out
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6));

describe("Stream end ordering", () => {
  for (const clientFormat of [FORMAT_OPENAI, FORMAT_OLLAMA]) {
    it(`waits for a slow ${clientFormat} client before translating more source data`, async () => {
      const res = new MockResponse();
      res.slow = true;
      const source = new Readable({ read() {} });
      const finished = once(res, "finish");
      setupStreamHandler(
        source,
        res as unknown as Response,
        clientFormat,
        FORMAT_OPENAI,
      );
      source.push(openAIChunk("first"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(res.content).to.contain("first");
      source.push(openAIChunk("second"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(res.content).not.to.contain("second");
      res.slow = false;
      res.writableNeedDrain = false;
      res.emit("drain");
      source.push("data: [DONE]\n\n");
      source.push(null);
      await finished;
      expect(res.content).to.contain("second");
    });
  }

  it("OpenAI backend -> Ollama client: text in the same read as [DONE] precedes done:true", async () => {
    const out = await run(
      [openAIChunk("Hello") + openAIChunk(" world") + "data: [DONE]\n\n"],
      FORMAT_OLLAMA,
      FORMAT_OPENAI,
    );
    const lines = ndjsonLines(out);
    const doneIdx = lines.findIndex((l) => l.done === true);
    expect(doneIdx).to.equal(lines.length - 1);
    const text = lines
      .slice(0, doneIdx)
      .map((l) => l.message?.content ?? l.response ?? "")
      .join("");
    expect(text).to.equal("Hello world");
  });

  it("Ollama backend -> OpenAI client: EOF without done:true ends with an error after queued chunks", async () => {
    const out = await run(
      [ollamaLine("Hello") + ollamaLine(" world")],
      FORMAT_OPENAI,
      FORMAT_OLLAMA,
    );
    const data = sseData(out);
    expect(data).to.not.include("[DONE]");
    const chunks = data.map(
      (d) =>
        JSON.parse(d) as {
          error?: { message?: string };
          choices?: Array<{ delta?: { content?: string } }>;
        },
    );
    expect(chunks[chunks.length - 1]?.error?.message).to.match(/ended/);
    const text = chunks
      .map((c) => c.choices?.[0]?.delta?.content ?? "")
      .join("");
    expect(text).to.equal("Hello world");
  });

  it("Ollama backend -> OpenAI client: one [DONE] after the final chunk when done:true and EOF share a read", async () => {
    const out = await run(
      [ollamaLine("Hello") + ollamaLine("", true)],
      FORMAT_OPENAI,
      FORMAT_OLLAMA,
    );
    const data = sseData(out);
    expect(data.filter((d) => d === "[DONE]")).to.have.length(1);
    expect(data[data.length - 1]).to.equal("[DONE]");
    const finishIdx = data.findIndex((d) =>
      d.includes('"finish_reason":"stop"'),
    );
    expect(finishIdx).to.be.greaterThan(-1);
    expect(finishIdx).to.be.lessThan(data.length - 1);
  });

  it("Ollama backend with tools -> OpenAI client: text keeps its place after a queued chunk", async () => {
    const out = await run(
      [
        `${JSON.stringify({ model: "test-model", message: { role: "assistant", content: "" }, done: false })}\n` +
          ollamaLine("Hi there") +
          ollamaLine("", true),
      ],
      FORMAT_OPENAI,
      FORMAT_OLLAMA,
      tools,
    );
    const data = sseData(out);
    expect(data[data.length - 1]).to.equal("[DONE]");
    const finishIdx = data.findIndex((d) =>
      d.includes('"finish_reason":"stop"'),
    );
    const textIdx = data.findIndex((d) => d.includes("Hi there"));
    expect(textIdx).to.be.greaterThan(-1);
    expect(textIdx).to.be.lessThan(finishIdx);
  });
});
