/**
 * SSE framing regressions: backend chunk boundaries never line up with SSE lines.
 *
 * - Issue #2: OpenRouter interleaves ": OPENROUTER PROCESSING" comments, which must be ignored.
 * - A `data:` line split across two TCP chunks must be reassembled (OpenAI → Ollama path).
 * - `data:` without a following space is valid SSE.
 * - A multi-byte UTF-8 character split across two chunks must not be corrupted.
 */

import { EventEmitter } from "events";
import { Readable } from "stream";

import { expect } from "chai";
import { describe, it } from "mocha";

import { FORMAT_OLLAMA, FORMAT_OPENAI } from "../../handlers/formatDetector.js";
import { setupStreamHandler } from "../../handlers/streamingHandler.js";

import type { Response } from "express";

class MockResponse extends EventEmitter {
  private readonly chunks: string[] = [];
  public headersSent = false;
  public writableEnded = false;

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

const sseChunk = (content: string): string =>
  JSON.stringify({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1,
    model: "test-model",
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  });

function run(
  pieces: Array<string | Buffer>,
  clientFormat: typeof FORMAT_OPENAI | typeof FORMAT_OLLAMA,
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
    pieces.map((p) => (typeof p === "string" ? Buffer.from(p) : p)),
    { objectMode: false },
  );
  setupStreamHandler(
    source,
    res as unknown as Response,
    clientFormat,
    FORMAT_OPENAI,
    [],
  );
  return done;
}

function openAIText(output: string): string {
  return output
    .split("\n")
    .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
    .map(
      (line) =>
        JSON.parse(line.slice(6)) as {
          choices?: Array<{ delta?: { content?: string } }>;
        },
    )
    .map((chunk) => chunk.choices?.[0]?.delta?.content ?? "")
    .join("");
}

function ollamaText(output: string): string {
  return output
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .map(
      (line) =>
        JSON.parse(line) as {
          response?: string;
          message?: { content?: string };
        },
    )
    .map((chunk) => chunk.message?.content ?? chunk.response ?? "")
    .join("");
}

describe("SSE framing", () => {
  it("ignores OpenRouter keep-alive comments and keeps content (issue #2)", async () => {
    const out = await run(
      [
        ": OPENROUTER PROCESSING\n\n",
        `data: ${sseChunk("Hello")}\n\n`,
        ": OPENROUTER PROCESSING\n\n",
        `data: ${sseChunk(" world")}\n\ndata: [DONE]\n\n`,
      ],
      FORMAT_OPENAI,
    );

    expect(openAIText(out)).to.equal("Hello world");
    expect(out).to.not.include("OPENROUTER");
  });

  it("accepts data lines without a space after the colon", async () => {
    const out = await run(
      [`data:${sseChunk("compact")}\n\ndata:[DONE]\n\n`],
      FORMAT_OPENAI,
    );
    expect(openAIText(out)).to.equal("compact");
  });

  it("reassembles a data line split across chunks for Ollama clients", async () => {
    const line = `data: ${sseChunk("split across packets")}\n\n`;
    const cut = Math.floor(line.length / 2);
    const out = await run(
      [
        ": OPENROUTER PROCESSING\n\n",
        line.slice(0, cut),
        line.slice(cut),
        "data: [DONE]\n\n",
      ],
      FORMAT_OLLAMA,
    );

    expect(ollamaText(out)).to.equal("split across packets");
  });

  it("does not corrupt a multi-byte character split between chunks", async () => {
    const bytes = Buffer.from(
      `data: ${sseChunk("héllo 👋")}\n\ndata: [DONE]\n\n`,
      "utf8",
    );
    const emoji = bytes.indexOf(Buffer.from("👋", "utf8"));
    const out = await run(
      [bytes.subarray(0, emoji + 2), bytes.subarray(emoji + 2)],
      FORMAT_OPENAI,
    );

    expect(openAIText(out)).to.equal("héllo 👋");
  });
});
