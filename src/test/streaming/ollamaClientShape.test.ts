import { EventEmitter } from "events";
import { Readable } from "stream";

import { expect } from "chai";
import { describe, it } from "mocha";

import { FORMAT_OLLAMA, FORMAT_OPENAI } from "../../handlers/formatDetector.js";
import { handleNonStreamingResponse } from "../../handlers/nonStreamingHandler.js";
import { OllamaLineJSONStreamProcessor } from "../../handlers/stream/processors/OllamaLineJSONStreamProcessor.js";
import { setupStreamHandler } from "../../handlers/streamingHandler.js";
import { OllamaResponseConverter } from "../../translation/converters/ollama/OllamaResponseConverter.js";
import { createConversionContext } from "../../translation/utils/contextFactory.js";

import type { GenericLLMResponse } from "../../translation/types/index.js";
import type { OpenAITool, RequestFormat } from "../../types/index.js";
import type { Response } from "express";

class MockResponse extends EventEmitter {
  public readonly chunks: string[] = [];
  public readonly headers: Record<string, string> = {};
  public writableEnded = false;
  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }
  end(): void {
    this.writableEnded = true;
    this.emit("finish");
  }
  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }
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

interface OllamaLine {
  done?: boolean;
  response?: string;
  message?: {
    role?: string;
    content?: string;
    tool_calls?: Array<{
      function: { name: string; arguments: Record<string, unknown> };
    }>;
  };
  tool_calls?: unknown[];
}

const tools: OpenAITool[] = [
  {
    type: "function",
    function: {
      name: "search",
      parameters: { type: "object", properties: {} },
    },
  },
];
const WRAPPER =
  "<toolbridge_calls><search><query>cats</query></search></toolbridge_calls>";

const parseLines = (out: string): OllamaLine[] => {
  expect(out).to.not.match(/^data:/m);
  return out
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as OllamaLine);
};

const chatLine = (content: string, done = false): string =>
  `${JSON.stringify({
    model: "m",
    created_at: "2024-01-01T00:00:00Z",
    message: { role: "assistant", content },
    done,
    ...(done ? { done_reason: "stop", eval_count: 5 } : {}),
  })}\n`;

const generateLine = (response: string, done = false): string =>
  `${JSON.stringify({
    model: "m",
    created_at: "2024-01-01T00:00:00Z",
    response,
    done,
  })}\n`;

const sse = (content: string): string =>
  `data: ${JSON.stringify({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  })}\n\n`;

const assertChatLines = (
  lines: OllamaLine[],
  text: string,
  toolName?: string,
): void => {
  for (const line of lines) {
    expect(line).to.not.have.property("response");
    expect(line).to.have.property("message");
  }
  expect(lines.map((l) => l.message?.content ?? "").join("")).to.equal(text);
  expect(lines.filter((l) => l.done === true)).to.have.length(1);
  expect(lines[lines.length - 1]?.done).to.equal(true);
  if (toolName) {
    const calls = lines.flatMap((l) => l.message?.tool_calls ?? []);
    expect(calls.map((c) => c.function.name)).to.deep.equal([toolName]);
    expect(calls[0]?.function.arguments).to.deep.equal({ query: "cats" });
  }
};

function run(
  pieces: string[],
  backend: RequestFormat,
  endpoint: "chat" | "generate",
  withTools = true,
): Promise<MockResponse> {
  const res = new MockResponse();
  const done = new Promise<MockResponse>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`stream did not finish; got: ${res.content}`)),
      2000,
    );
    res.on("finish", () => {
      clearTimeout(timer);
      setImmediate(() => resolve(res));
    });
  });
  const body =
    endpoint === "chat"
      ? {
          model: "m",
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }
      : {
          model: "m",
          stream: true,
          prompt: "hi",
          messages: [{ role: "user", content: "hi" }],
        };
  const source = Readable.from(
    pieces.map((p) => Buffer.from(p)),
    { objectMode: false },
  );
  setupStreamHandler(
    source,
    res as unknown as Response,
    FORMAT_OLLAMA,
    backend,
    withTools ? tools : [],
    undefined,
    body,
    endpoint,
  );
  return done;
}

const sseToolDeltas = (
  finish: string | null,
  calls: Array<{ index: number; id?: string; name?: string; args: string }>,
): string =>
  `data: ${JSON.stringify({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: calls.map((c) => ({
            index: c.index,
            ...(c.id ? { id: c.id, type: "function" } : {}),
            function: {
              ...(c.name ? { name: c.name } : {}),
              arguments: c.args,
            },
          })),
        },
        finish_reason: finish,
      },
    ],
  })}\n\n`;

const sseFinish = (reason: string): string =>
  `data: ${JSON.stringify({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: {}, finish_reason: reason }],
  })}\n\n`;

describe("Ollama client response shapes", () => {
  describe("native Ollama backend", () => {
    it("/api/chat: NDJSON with message.content", async () => {
      const res = await run(
        [chatLine("Hello") + chatLine(" world") + chatLine("", true)],
        FORMAT_OLLAMA,
        "chat",
      );
      expect(res.headers["content-type"]).to.equal("application/x-ndjson");
      assertChatLines(parseLines(res.content), "Hello world");
    });

    it("/api/chat: XML tool call becomes message.tool_calls", async () => {
      const res = await run(
        [chatLine("Sure. ") + chatLine(WRAPPER) + chatLine("", true)],
        FORMAT_OLLAMA,
        "chat",
      );
      assertChatLines(parseLines(res.content), "Sure. ", "search");
    });

    it("/api/generate: NDJSON with response", async () => {
      const res = await run(
        [generateLine("Hi") + generateLine("", true)],
        FORMAT_OLLAMA,
        "generate",
      );
      const lines = parseLines(res.content);
      expect(lines.map((l) => l.response ?? "").join("")).to.equal("Hi");
      expect(lines[lines.length - 1]?.done).to.equal(true);
    });

    const callLine = (
      message: Record<string, unknown> = {},
      end: Record<string, unknown> = {},
    ): string =>
      `${JSON.stringify({
        model: "m",
        created_at: "2024-01-01T00:00:00Z",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            { function: { name: "search", arguments: { query: "cats" } } },
          ],
          ...message,
        },
        done: false,
        ...end,
      })}\n`;
    const end = { done: true, done_reason: "stop", eval_count: 5 };

    for (const [name, reply, text] of [
      ["in a line of its own", callLine() + chatLine("", true), "Sure. "],
      ["in the last line", callLine({}, end), "Sure. "],
      [
        "with text in the last line",
        callLine({ content: "Ok." }, end),
        "Sure. Ok.",
      ],
    ] as const) {
      for (const endpoint of ["chat", "generate"] as const) {
        for (const withTools of [true, false]) {
          it(`/api/${endpoint}: keeps a native tool call ${name}, ${withTools ? "with" : "without"} known tools`, async () => {
            const res = await run(
              [chatLine("Sure. ") + reply],
              FORMAT_OLLAMA,
              endpoint,
              withTools,
            );
            const lines = parseLines(res.content);
            const parts = lines.map((line) =>
              endpoint === "chat"
                ? {
                    text: line.message?.content,
                    calls: line.message?.tool_calls,
                  }
                : { text: line.response, calls: line.tool_calls },
            );
            expect(parts.map((part) => part.text).join("")).to.equal(text);
            expect(parts.flatMap((part) => part.calls ?? [])).to.deep.equal([
              { function: { name: "search", arguments: { query: "cats" } } },
            ]);
            expect(lines.map((line) => line.done).lastIndexOf(false)).to.equal(
              lines.length - 2,
            );
            expect(lines.at(-1)).to.include(end);
          });
        }
      }
    }

    it("keeps thinking in the last line", async () => {
      const thinking = "Hm.";
      const last = callLine({ thinking, tool_calls: undefined }, end);
      const chat = await run([last], FORMAT_OLLAMA, "chat", false);
      expect(parseLines(chat.content)[0]?.message).to.include({ thinking });
      const generate = await run([last], FORMAT_OLLAMA, "generate", false);
      expect(parseLines(generate.content)[0]).to.include({ thinking });
    });

    it("processor used directly defaults to /api/chat shape", () => {
      const res = new MockResponse();
      const processor = new OllamaLineJSONStreamProcessor(
        res as unknown as Response,
      );
      processor.processChunk(chatLine("Hey") + chatLine("", true));
      assertChatLines(parseLines(res.content), "Hey");
    });
  });

  describe("OpenAI backend", () => {
    it("/api/chat: NDJSON with message.content", async () => {
      const res = await run(
        [sse("Hello") + sse(" world") + "data: [DONE]\n\n"],
        FORMAT_OPENAI,
        "chat",
      );
      expect(res.headers["content-type"]).to.equal("application/x-ndjson");
      assertChatLines(parseLines(res.content), "Hello world");
    });

    it("/api/chat: XML tool call becomes message.tool_calls", async () => {
      const res = await run(
        [sse("Sure. ") + sse(WRAPPER) + "data: [DONE]\n\n"],
        FORMAT_OPENAI,
        "chat",
      );
      assertChatLines(parseLines(res.content), "Sure. ", "search");
    });

    it("/api/chat: native tool_call deltas become one message.tool_calls", async () => {
      const res = await run(
        [
          sse("Checking. "),
          sseToolDeltas(null, [
            { index: 0, id: "call_a", name: "search", args: "" },
          ]),
          sseToolDeltas(null, [{ index: 0, args: '{"query":' }]),
          sseToolDeltas(null, [
            { index: 0, args: '"cats"}' },
            {
              index: 1,
              id: "call_b",
              name: "search",
              args: '{"query":"dogs"}',
            },
          ]),
          sseFinish("tool_calls"),
          "data: [DONE]\n\n",
        ],
        FORMAT_OPENAI,
        "chat",
        false,
      );
      const lines = parseLines(res.content);
      expect(lines.map((l) => l.message?.content ?? "").join("")).to.equal(
        "Checking. ",
      );
      const withCalls = lines.filter(
        (l) => (l.message?.tool_calls ?? []).length > 0,
      );
      expect(withCalls).to.have.length(1);
      expect(
        withCalls[0]?.message?.tool_calls?.map((c) => c.function.arguments),
      ).to.deep.equal([{ query: "cats" }, { query: "dogs" }]);
      expect(lines.filter((l) => l.done === true)).to.have.length(1);
      expect(lines[lines.length - 1]?.done).to.equal(true);
    });

    it("/api/chat: native tool calls are flushed when the stream ends without finish_reason", async () => {
      const res = await run(
        [
          sseToolDeltas(null, [
            {
              index: 0,
              id: "call_a",
              name: "search",
              args: '{"query":"cats"}',
            },
          ]),
          "data: [DONE]\n\n",
        ],
        FORMAT_OPENAI,
        "chat",
        false,
      );
      assertChatLines(parseLines(res.content), "", "search");
    });

    it("/api/generate: NDJSON with response", async () => {
      const res = await run(
        [sse("Hi") + "data: [DONE]\n\n"],
        FORMAT_OPENAI,
        "generate",
      );
      const lines = parseLines(res.content);
      for (const line of lines) {
        expect(line).to.not.have.property("message");
      }
      expect(lines.map((l) => l.response ?? "").join("")).to.equal("Hi");
    });
  });

  it("non-streaming converter puts tool calls in message.tool_calls", async () => {
    const generic = {
      id: "x",
      object: "chat.completion",
      created: 1,
      model: "m",
      provider: "openai",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "search", arguments: '{"query":"cats"}' },
              },
            ],
          },
          finishReason: "tool_calls",
        },
      ],
    } as unknown as GenericLLMResponse;
    const out = (await new OllamaResponseConverter().fromGeneric(
      generic,
      createConversionContext("openai", "ollama"),
    )) as OllamaLine;
    expect(
      out.message?.tool_calls?.map((c) => ({
        name: c.function.name,
        arguments: c.function.arguments,
      })),
    ).to.deep.equal([{ name: "search", arguments: { query: "cats" } }]);
    expect(out.message?.content).to.equal("");
  });

  describe("non-streaming endpoint shape", () => {
    const openaiResponse = (): unknown => ({
      id: "x",
      object: "chat.completion",
      created: 1,
      model: "m",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Hi" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });

    it("/api/chat has message and no response", async () => {
      const out = (await handleNonStreamingResponse(
        openaiResponse(),
        FORMAT_OLLAMA,
        FORMAT_OPENAI,
        [],
        "chat",
      )) as OllamaLine;
      expect(out).to.not.have.property("response");
      expect(out.message?.content).to.equal("Hi");
    });

    it("/api/generate has response and no message", async () => {
      const out = (await handleNonStreamingResponse(
        openaiResponse(),
        FORMAT_OLLAMA,
        FORMAT_OPENAI,
        [],
        "generate",
      )) as OllamaLine;
      expect(out).to.not.have.property("message");
      expect(out.response).to.equal("Hi");
    });

    it("/api/generate from an Ollama chat backend moves message.content to response", async () => {
      const backend = {
        model: "m",
        created_at: "2024-01-01T00:00:00Z",
        message: { role: "assistant", content: "Yo" },
        done: true,
      };
      const out = (await handleNonStreamingResponse(
        backend,
        FORMAT_OLLAMA,
        FORMAT_OLLAMA,
        [],
        "generate",
      )) as OllamaLine;
      expect(out).to.not.have.property("message");
      expect(out.response).to.equal("Yo");
    });
  });
});
