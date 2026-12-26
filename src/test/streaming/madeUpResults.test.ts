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
  body = "";

  setHeader(): void {}

  write(chunk: string): boolean {
    this.headersSent = true;
    this.body += chunk;
    return true;
  }

  end(): void {
    this.writableEnded = true;
    this.emit("finish");
  }
}

const tools: OpenAITool[] = [
  {
    type: "function",
    function: { name: "run", parameters: { type: "object", properties: {} } },
  },
];

const call = (command: string): string =>
  `<toolbridge_calls><run><command>${command}</command></run></toolbridge_calls>`;
const RESULT = '\n<tool_result name="run">\na.txt\n</tool_result>\n';

const openaiChunk = (
  content: string,
  finish: string | null = null,
  index = 0,
): string =>
  `data: ${JSON.stringify({
    id: "c",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index, delta: { content }, finish_reason: finish }],
  })}\n\n`;

const textChunk = (backend: RequestFormat, content: string): string =>
  backend === FORMAT_OPENAI
    ? openaiChunk(content)
    : `${JSON.stringify({ model: "m", message: { role: "assistant", content }, done: false })}\n`;

interface Options {
  client?: RequestFormat;
  backend?: RequestFormat;
  body?: unknown;
  onStreamError?: () => void;
}

/** Streams the pieces. A backend that `goesOn` then stays open. */
async function stream(
  pieces: string[],
  goesOn: boolean,
  {
    client = FORMAT_OPENAI,
    backend = FORMAT_OPENAI,
    body,
    onStreamError,
  }: Options = {},
): Promise<{ body: string; source: Readable }> {
  const source = Readable.from(
    (async function* () {
      yield* pieces;
      if (goesOn) {
        await new Promise(() => undefined);
      }
    })(),
  );
  const res = new MockResponse();
  const finished = once(res, "finish", { signal: AbortSignal.timeout(1000) });
  setupStreamHandler(
    source,
    res as unknown as Response,
    client,
    backend,
    tools,
    undefined,
    body,
    "chat",
    onStreamError,
  );
  await finished;
  return { body: res.body, source };
}

const jsonLines = (body: string): Array<Record<string, any>> =>
  body
    .split("\n")
    .map((line) => line.replace(/^data: /, ""))
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));

const callsIn = (body: string): unknown[] =>
  jsonLines(body)
    .flatMap(
      ({ choices, message }) =>
        (message ?? choices?.[0]?.delta)?.tool_calls ?? [],
    )
    .map(({ function: { arguments: args } }) =>
      typeof args === "string" ? JSON.parse(args) : args,
    );

describe("A tool result that the model makes up", () => {
  for (const client of [FORMAT_OPENAI, FORMAT_OLLAMA] as const) {
    for (const backend of [FORMAT_OPENAI, FORMAT_OLLAMA] as const) {
      it(`ends the reply, ${backend} backend -> ${client} client`, async () => {
        const text = [call("ls"), RESULT.slice(0, 7), RESULT.slice(7), "So "];
        const pieces = text.map((piece) => textChunk(backend, piece));
        const { body, source } = await stream(pieces, true, {
          client,
          backend,
        });
        assert.deepEqual(callsIn(body), [{ command: "ls" }]);
        assert.ok(!body.includes("error"), body);
        if (client === FORMAT_OPENAI) {
          const last = jsonLines(body).at(-1);
          assert.equal(last?.["choices"][0].finish_reason, "tool_calls");
          assert.ok(body.endsWith("data: [DONE]\n\n"));
        } else {
          assert.equal(jsonLines(body).at(-1)?.["done"], true);
        }
        await new Promise(setImmediate);
        assert.ok(source.destroyed, "the backend's stream is still open");
      });
    }
  }

  it("doesn't end another choice of the reply", async () => {
    const { body } = await stream(
      [
        openaiChunk(call("ls") + RESULT),
        openaiChunk("The other ", null, 1),
        openaiChunk("choice", null, 1),
        openaiChunk("", "stop", 1),
      ],
      true,
      { body: { n: 2 } },
    );
    const other = jsonLines(body)
      .map(({ choices }) => choices[0])
      .filter(({ index }) => index === 1);
    assert.equal(
      other.map(({ delta }) => delta.content ?? "").join(""),
      "The other choice",
    );
    assert.equal(other.at(-1)?.finish_reason, "stop");
  });

  it("lets the gateway read the token usage at the end", async () => {
    const usage = { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 };
    const pieces = [
      openaiChunk(call("ls") + RESULT),
      openaiChunk("So ", "stop"),
      `data: ${JSON.stringify({ choices: [], usage })}\n\n`,
      "data: [DONE]\n\n",
    ];
    const { source } = await stream(pieces, false, {
      onStreamError: () => assert.fail("The stream failed"),
    });
    await once(source, "close");
    assert.ok(source.readableEnded, "the end of the stream wasn't read");
  });

  it("doesn't end a reply that only has the text of one", async () => {
    const text = `Results look like this:${RESULT}Shall I run it?`;
    const { body } = await stream(
      [openaiChunk(text), openaiChunk("", "stop"), "data: [DONE]\n\n"],
      false,
    );
    const got = jsonLines(body).map((c) => c["choices"][0].delta.content ?? "");
    assert.equal(got.join(""), text);
  });
});
