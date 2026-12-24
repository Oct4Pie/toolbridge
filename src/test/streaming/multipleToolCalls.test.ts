import { EventEmitter } from "events";
import { Readable } from "stream";

import { expect } from "chai";
import { describe, it } from "mocha";

import { FORMAT_OLLAMA, FORMAT_OPENAI } from "../../handlers/formatDetector.js";
import { handleNonStreamingResponse } from "../../handlers/nonStreamingHandler.js";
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

const sse = (content: string, index = 0): string =>
  `data: ${JSON.stringify({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index, delta: { content }, finish_reason: null }],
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
  index?: number;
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

describe("OpenAI completion choices", () => {
  it("keeps each streamed choice's tool fragments, text and finish reason separate", async () => {
    const wrapper0 =
      "<toolbridge_calls><search><query>cats</query></search></toolbridge_calls>";
    const wrapper1 =
      "<toolbridge_calls><search><query>dogs</query></search></toolbridge_calls>";
    const out = await run(
      [
        sse(wrapper0.slice(0, 19), 0),
        sse(wrapper1.slice(0, 19), 1),
        sse(wrapper0.slice(19), 0),
        sse(wrapper1.slice(19), 1),
        sse("An independent text choice.", 2),
        "data: [DONE]\n\n",
      ],
      FORMAT_OPENAI,
      FORMAT_OPENAI,
    );
    const choices = parseSSE(out);
    const calls = choices.flatMap(({ index, delta }) =>
      (delta?.tool_calls ?? []).map((call) => [
        index,
        JSON.parse(call.function.arguments),
      ]),
    );
    expect(calls).to.deep.equal([
      [0, { query: "cats" }],
      [1, { query: "dogs" }],
    ]);
    expect(
      choices
        .filter((choice) => choice.finish_reason === "tool_calls")
        .map((choice) => choice.index),
    ).to.deep.equal([0, 1]);
    expect(
      choices.find((choice) => choice.index === 2)?.delta?.content,
    ).to.equal("An independent text choice.");
    expect(out).not.to.contain("<toolbridge_calls>");
  });

  it("translates XML in every non-streaming choice", async () => {
    const completion = {
      choices: [
        {
          index: 0,
          message: { content: "Ordinary text" },
          finish_reason: "stop",
        },
        { index: 1, message: { content: WRAPPER }, finish_reason: "stop" },
      ],
    };
    await handleNonStreamingResponse(completion, FORMAT_OPENAI, FORMAT_OPENAI, [
      "search",
      "run_code",
    ]);
    expect(completion.choices[0]?.message.content).to.equal("Ordinary text");
    expect(completion.choices[1]?.finish_reason).to.equal("tool_calls");
    expect(completion.choices[1]?.message)
      .to.have.property("tool_calls")
      .with.length(2);
  });
});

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

interface Reply {
  text: string;
  calls: Array<[string, unknown]>;
  indexes: number[];
  ids: string[];
  finish: string[];
}

interface Message {
  content?: string | null;
  tool_calls?: Array<{
    index?: number;
    id: string;
    function: { index?: number; name: string; arguments: unknown };
  }>;
}

const readReply = (messages: Message[], finish: string[]): Reply => {
  const calls = messages.flatMap((message) => message.tool_calls ?? []);
  return {
    text: messages.map((message) => message.content ?? "").join(""),
    calls: calls.map(({ function: { name, arguments: args } }) => [
      name,
      typeof args === "string" ? JSON.parse(args) : args,
    ]),
    indexes: calls.map((call) => call.index ?? call.function.index ?? -1),
    ids: calls.map((call) => call.id),
    finish,
  };
};

const streamReply = async (
  reply: string,
  size: number,
  client: RequestFormat,
  backend: RequestFormat,
): Promise<Reply> => {
  const pieces: string[] = [];
  for (let at = 0; at < reply.length; at += size) {
    const piece = reply.slice(at, at + size);
    pieces.push(backend === FORMAT_OPENAI ? sse(piece) : ollamaLine(piece));
  }
  const last =
    backend === FORMAT_OPENAI
      ? [sse("").replace('"finish_reason":null', '"finish_reason":"stop"')]
      : [ollamaLine("", true)];
  const done = backend === FORMAT_OPENAI ? ["data: [DONE]\n\n"] : [];
  const out = await run([...pieces, ...last, ...done], client, backend);
  if (client === FORMAT_OPENAI) {
    const choices = parseSSE(out);
    return readReply(
      choices.map((choice) => (choice.delta ?? {}) as Message),
      choices.flatMap((choice) => {
        const what = choice.delta?.tool_calls ? ["call"] : [];
        return choice.finish_reason ? [...what, choice.finish_reason] : what;
      }),
    );
  }
  return readReply(
    out
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { message?: Message }).message ?? {}),
    [],
  );
};

const wholeReply = async (
  reply: string,
  client: RequestFormat,
  backend: RequestFormat,
): Promise<Reply> => {
  const message = { role: "assistant", content: reply };
  const response = (await handleNonStreamingResponse(
    backend === FORMAT_OPENAI
      ? { choices: [{ index: 0, message, finish_reason: "stop" }] }
      : { model: "m", message, done: true },
    client,
    backend,
    ["search", "run_code"],
  )) as { choices?: Array<{ message: Message }>; message?: Message };
  return readReply(
    [response.choices?.[0]?.message ?? response.message ?? {}],
    [],
  );
};

const search = (query: string): string =>
  `<search><query>${query}</query></search>`;
const runCode = (code: string): string =>
  `<run_code><code>${code}</code></run_code>`;
const inWrapper = (xml: string): string =>
  `<toolbridge_calls>${xml}</toolbridge_calls>`;

const ROUTES: Array<[RequestFormat, RequestFormat]> = [
  [FORMAT_OPENAI, FORMAT_OPENAI],
  [FORMAT_OPENAI, FORMAT_OLLAMA],
  [FORMAT_OLLAMA, FORMAT_OPENAI],
  [FORMAT_OLLAMA, FORMAT_OLLAMA],
];

describe("Several calls that don't share a wrapper", () => {
  const RUN_CATS = [
    ["run_code", { code: "1" }],
    ["search", { query: "cats" }],
  ];
  const cases: Array<[string, string, unknown[]]> = [
    [
      "each in its own wrapper",
      `${inWrapper(runCode("1"))}\n${inWrapper(search("cats"))}`,
      RUN_CATS,
    ],
    [
      "with other tags around them",
      `${runCode("1")}<hr>${search("cats")}<hr>`,
      RUN_CATS,
    ],
    [
      "without a wrapper",
      `${runCode("1")}\nThen:\n${search("cats")}`,
      RUN_CATS,
    ],
    [
      "one with a wrapper and one without",
      `${runCode("1")}\n${inWrapper(search("cats"))}`,
      RUN_CATS,
    ],
    [
      "three wrappers, one with two calls",
      [search("a"), search("b") + runCode("2"), search("a")]
        .map(inWrapper)
        .join("\n\n"),
      [
        ["search", { query: "a" }],
        ["search", { query: "b" }],
        ["run_code", { code: "2" }],
        ["search", { query: "a" }],
      ],
    ],
    [
      "a call after a result that the model made up",
      `${inWrapper(runCode("1"))}\n<tool_result name="run_code">\n5\n</tool_result>\n${inWrapper(search("cats"))}`,
      RUN_CATS.slice(0, 1),
    ],
  ];

  for (const [client, backend] of ROUTES) {
    describe(`${backend} backend -> ${client} client`, () => {
      for (const [name, reply, expected] of cases) {
        it(`${name}: streamed`, async () => {
          for (const size of [1, 4, 5, 23, reply.length]) {
            const got = await streamReply(PROSE + reply, size, client, backend);
            expect(got.calls).to.deep.equal(expected);
            expect(got.text).to.equal(PROSE);
            expect(got.indexes).to.deep.equal(expected.map((_, i) => i));
            expect(new Set(got.ids).size).to.equal(expected.length);
            if (client === FORMAT_OPENAI) {
              const calls = expected.map(() => "call");
              expect(got.finish).to.deep.equal([...calls, "tool_calls"]);
            }
          }
        });

        it(`${name}: not streamed`, async () => {
          const got = await wholeReply(PROSE + reply, client, backend);
          expect(got.calls).to.deep.equal(expected);
        });
      }
    });
  }
});

describe("Text that is held back as a possible call", () => {
  for (const [client, backend] of ROUTES) {
    it(`${backend} backend -> ${client} client: arrives whole, before the finish reason`, async () => {
      for (const text of ["1 < 2 and <table> here", "ends with <", "a <sear"]) {
        for (const size of [1, 3, text.length]) {
          const got = await streamReply(text, size, client, backend);
          expect(got.text).to.equal(text);
          expect(got.calls).to.deep.equal([]);
        }
      }
    });
  }

  it("sends a call in an unclosed wrapper before the only finish reason", async () => {
    for (const backend of [FORMAT_OPENAI, FORMAT_OLLAMA] as const) {
      const reply = `<toolbridge_calls>${search("cats")}`;
      const got = await streamReply(reply, 9, FORMAT_OPENAI, backend);
      expect(got.calls).to.deep.equal([["search", { query: "cats" }]]);
      expect(got.finish).to.deep.equal(["call", "tool_calls"]);
    }
  });

  it("finds a call that starts in the same chunk as another tag", async () => {
    const text = "<b>Sure.</b> ";
    const reply = text + search("cats");
    for (const [client, backend] of ROUTES) {
      for (let size = 1; size <= reply.length; size++) {
        const got = await streamReply(reply, size, client, backend);
        expect(got.text).to.equal(text);
        expect(got.calls).to.deep.equal([["search", { query: "cats" }]]);
      }
    }
  });

  it("sends held text before the finish reason", async () => {
    const out = await run(
      [
        sse("ends with <"),
        sse("").replace('"finish_reason":null', '"finish_reason":"length"'),
        "data: [DONE]\n\n",
      ],
      FORMAT_OPENAI,
      FORMAT_OPENAI,
    );
    const choices = parseSSE(out);
    expect(choices.at(-1)?.finish_reason).to.equal("length");
    expect(choices.map((c) => c.delta?.content ?? "").join("")).to.equal(
      "ends with <",
    );
  });
});
