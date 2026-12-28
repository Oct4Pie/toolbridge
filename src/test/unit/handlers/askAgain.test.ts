import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { PassThrough, Readable } from "node:stream";

import axios, { AxiosError, AxiosHeaders } from "axios";
import express from "express";
import { after, afterEach, before, beforeEach, describe, it } from "mocha";

import { messagesHandler } from "../../../handlers/adapters/messages.js";
import { responsesHandler } from "../../../handlers/adapters/responses/index.js";
import { withSecondTry } from "../../../handlers/askAgain/index.js";
import chatHandler from "../../../handlers/chatHandler.js";
import { configService } from "../../../services/index.js";

import type { AddressInfo } from "node:net";

type Data = Record<string, any>;

const run = {
  type: "function",
  function: {
    name: "run",
    parameters: { type: "object", properties: { cmd: { type: "string" } } },
  },
};
const messages = [{ role: "user", content: "hi" }];
const wrap = (calls: string): string =>
  `<toolbridge_calls>\n${calls}\n</toolbridge_calls>`;
const GOOD = wrap("<run><cmd>ls</cmd></run>");

const broken = {
  "a tool that doesn't exist": wrap("<shell><cmd>ls</cmd></shell>"),
  "a wrapper without a call": wrap(""),
  "a call cut in the middle": "<toolbridge_calls>\n<run><cmd>ls",
  "broken JSON":
    '<tool_call>\n{"name": "run", "arguments": {"cmd": "ls}\n</tool_call>',
  "broken JSON without tags": '{"name": "run", "arguments": {"cmd": "ls}',
};

const sse = (data: object): string => `data: ${JSON.stringify(data)}\n\n`;

/** What an OpenAI-compatible backend sends for a text. */
function openAIReply(text: string, stream: boolean, finish = "stop"): unknown {
  const usage = { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 };
  if (!stream) {
    const message = { role: "assistant", content: text };
    return { choices: [{ index: 0, message, finish_reason: finish }], usage };
  }
  const piece = (delta: object, finish_reason: string | null = null) =>
    sse({ id: "c", choices: [{ index: 0, delta, finish_reason }] });
  const body = [
    piece({ role: "assistant", content: "" }),
    ...(text.match(/[\s\S]{1,5}/g) ?? []).map((content) => piece({ content })),
    piece({}, finish),
    sse({ id: "c", choices: [], usage }),
    "data: [DONE]\n\n",
  ].join("");
  // Backends don't send whole events. Each character comes alone here.
  return Readable.from(body.split(""), { objectMode: false });
}

function ollamaReply(text: string, stream: boolean): unknown {
  const reply = (content: string, done: boolean): Data => ({
    model: "m",
    created_at: "2026-01-01T00:00:00Z",
    message: { role: "assistant", content },
    done,
    ...(done && { done_reason: "stop", prompt_eval_count: 5, eval_count: 7 }),
  });
  if (!stream) {
    return reply(text, true);
  }
  const pieces = [reply(text.slice(0, 20), false), reply(text.slice(20), true)];
  return Readable.from(
    pieces.map((piece) => `${JSON.stringify(piece)}\n`),
    {
      objectMode: false,
    },
  );
}

describe("Asking the model once more for its tool call", () => {
  const adapter = axios.defaults.adapter;
  let server: Server;
  let base = "";
  let sent: Data[] = [];

  before(async () => {
    const app = express().use(express.json());
    app.post(["/v1/chat/completions", "/api/chat"], chatHandler);
    app.post("/v1/messages", messagesHandler);
    app.post("/v1/responses", responsesHandler(chatHandler));
    server = createServer(app).listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.close();
  });

  beforeEach(() => {
    configService.shouldAskAgain = () => true;
  });

  afterEach(() => {
    Reflect.deleteProperty(configService, "shouldAskAgain");
    if (adapter) {
      axios.defaults.adapter = adapter;
    }
  });

  /** Answers each request with the next reply. */
  function backend(replies: Array<(stream: boolean) => unknown>): void {
    sent = [];
    axios.defaults.adapter = async (config) => {
      const body = JSON.parse(String(config.data)) as Data;
      const reply = replies[sent.length];
      sent.push(body);
      return {
        data: reply?.(body["stream"] === true),
        status: 200,
        statusText: "OK",
        headers: {},
        config: { ...config, headers: new AxiosHeaders() },
      };
    };
  }

  const texts = (first: string, second: string): void =>
    backend(
      [first, second].map((text) => (stream) => openAIReply(text, stream)),
    );

  async function ask(
    stream: boolean,
    extra: object = {},
    headers: Record<string, string> = {},
  ): Promise<Data> {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({
        model: "m",
        stream,
        stream_options: { include_usage: true },
        messages,
        tools: [run],
        ...extra,
      }),
    });
    const body = await response.text();
    const parts: Data[] = stream
      ? body
          .split("\n")
          .filter((line) => line.startsWith("data: {"))
          .map((line) => JSON.parse(line.slice(6)))
      : [JSON.parse(body)];
    const choices = parts.flatMap((part) => part["choices"] ?? []);
    const pieces = choices.map((choice) => choice.delta ?? choice.message);
    return {
      text: pieces.map((piece) => piece.content ?? "").join(""),
      calls: pieces.flatMap((piece) =>
        (piece.tool_calls ?? []).map(
          (call: Data) =>
            `${call["function"].name ?? ""}${call["function"].arguments ?? ""}`,
        ),
      ),
      finish: choices.map((choice) => choice.finish_reason).find(Boolean),
      tokens: parts.map((part) => part["usage"]?.total_tokens).find(Boolean),
    };
  }

  const expected = {
    text: "Let me look.",
    calls: 'run{"cmd":"ls"}',
    finish: "tool_calls",
    tokens: 12,
  };
  const tidy = (reply: Data): Data => ({
    ...reply,
    text: reply["text"].trim(),
    calls: reply["calls"].join(""),
  });

  for (const stream of [false, true]) {
    const how = stream ? "streamed" : "whole";

    for (const [name, call] of Object.entries(broken)) {
      it(`replaces ${name}, ${how}`, async () => {
        texts(`Let me look.\n${call}`, `Sorry.\n${GOOD}`);
        assert.deepEqual(tidy(await ask(stream)), expected);
        assert.equal(sent.length, 2);
      });
    }

    it(`adds a call that is required, ${how}`, async () => {
      texts("Let me look.", GOOD);
      const reply = await ask(stream, { tool_choice: "required" });
      assert.deepEqual(tidy(reply), expected);
    });

    it(`does it with an Ollama backend, ${how}`, async () => {
      backend(
        [`Let me look.\n${wrap("")}`, GOOD].map(
          (text) => (streamed) => ollamaReply(text, streamed),
        ),
      );
      const reply = await ask(stream, {}, { "x-backend-format": "ollama" });
      assert.deepEqual(tidy(reply), expected);
      assert.equal(sent[1]?.["stream"], false);
    });

    const thinking = "I could use <toolbridge_calls>.</think>";
    it(`replaces only the call after the thinking, ${how}`, async () => {
      const text = `<think>${thinking}Let me look.`;
      texts(`${text}\n${wrap("")}`, GOOD);
      assert.deepEqual(tidy(await ask(stream)), { ...expected, text });
    });

    const example = "Write <toolbridge_calls> first, and then the tool.";
    const kept: [string, string, (stream: boolean) => unknown][] = [
      ["the model meant no call", example, () => openAIReply("NO_CALL", false)],
      [
        "the second call is broken too",
        wrap(""),
        () => openAIReply(wrap(""), false),
      ],
      [
        "the second request fails",
        wrap(""),
        () => {
          throw new AxiosError("no", "ERR_BAD_REQUEST", undefined, undefined, {
            data: {},
            status: 400,
            statusText: "Bad Request",
            headers: {},
            config: { headers: new AxiosHeaders() },
          });
        },
      ],
    ];
    for (const [name, first, second] of kept) {
      it(`keeps the first reply when ${name}, ${how}`, async () => {
        backend([(streamed) => openAIReply(first, streamed), second]);
        const reply = await ask(stream);
        assert.deepEqual(
          { ...reply, asked: sent.length > 1 },
          { text: first, calls: [], finish: "stop", tokens: 12, asked: true },
        );
      });
    }

    const single: [string, string, object?, Record<string, string>?][] = [
      ["a call that can be read", `Let me look.\n${GOOD}`],
      ["plain text", "I'm done if a <"],
      ["a call mentioned in backticks", "Write `<toolbridge_calls>` first."],
      ["a call mentioned in the thinking", `<think>${thinking}It's 4.`],
      ["the same without the opening tag", `${thinking}It's 4.`],
      ["several choices", wrap(""), { n: 2 }],
      ["no tools", wrap(""), { tools: [] }],
      ["native tools", wrap(""), {}, { "x-toolbridge-pass-tools": "true" }],
    ];
    for (const [name, first, extra, headers] of single) {
      it(`doesn't ask again with ${name}, ${how}`, async () => {
        texts(first, GOOD);
        const reply = await ask(stream, extra, headers);
        assert.equal(sent.length, 1);
        if (reply["calls"].length === 0 && !extra) {
          assert.equal(reply["text"], first);
        }
      });
    }

    it(`doesn't ask again at the token limit, ${how}`, async () => {
      backend([(streamed) => openAIReply(wrap(""), streamed, "length")]);
      await ask(stream);
      assert.equal(sent.length, 1);
    });

    it(`doesn't ask again unless it's turned on, ${how}`, async () => {
      Reflect.deleteProperty(configService, "shouldAskAgain");
      texts(wrap(""), GOOD);
      assert.equal((await ask(stream))["text"], wrap(""));
      assert.equal(sent.length, 1);
    });
  }

  const { parameters } = run.function;
  const requests: Record<string, object> = {
    "/v1/messages": {
      max_tokens: 9,
      messages,
      tools: [{ name: "run", input_schema: parameters }],
    },
    "/v1/responses": {
      input: "hi",
      tools: [{ type: "function", name: "run", parameters }],
    },
    "/api/chat": { messages, tools: [run] },
  };
  for (const [path, request] of Object.entries(requests)) {
    for (const stream of [false, true]) {
      it(`gives the second call on ${path}${stream ? ", streamed" : ""}`, async () => {
        const two = wrap("<run><cmd>ls</cmd></run><run><cmd>pwd</cmd></run>");
        texts(`Let me look.\n${wrap("")}`, two);
        const response = await fetch(base + path, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "m", stream, ...request }),
        });
        const reply = await response.text();
        assert.equal(response.status, 200, reply);
        assert.equal(sent.length, 2);
        assert.match(reply, /ls[\s\S]*pwd/);
        assert.doesNotMatch(reply, /toolbridge_calls/);
      });
    }
  }

  it("shows the model its reply and says what to do", async () => {
    texts(`Let me look.\n${wrap("")}`, GOOD);
    await ask(true);
    const [first, second] = sent;
    assert.equal(second?.["stream"], false);
    assert.equal(second?.["stream_options"], undefined);
    assert.deepEqual(second?.["messages"].slice(0, -2), first?.["messages"]);
    const [reply, question] = second?.["messages"].slice(-2) ?? [];
    assert.deepEqual(reply, {
      role: "assistant",
      content: `Let me look.\n${wrap("")}`,
    });
    assert.match(question.content, /can't be read.* run\. .*NO_CALL/);
  });

  it("names the tool that has to be called", async () => {
    texts("Let me look.", GOOD);
    const tool_choice = { type: "function", function: { name: "run" } };
    await ask(false, { tool_choice });
    const question = sent[1]?.["messages"].at(-1).content;
    assert.match(question, /^You have to call "run" now/);
    assert.doesNotMatch(question, /NO_CALL/);
  });

  it("stops the backend when the client leaves", async () => {
    const source = new PassThrough();
    const reply = (await withSecondTry(source, {
      request: { messages },
      toolNames: ["run"],
      schemas: new Map(),
      send: () => Promise.reject(new Error("not needed")),
    })) as Readable;
    source.write(sse({ choices: [{ index: 0, delta: { content: "Hi" } }] }));
    await once(reply, "data");
    reply.destroy();
    await new Promise((resolve) => source.once("close", resolve));
    assert.ok(source.destroyed);
  });

  it("passes on what it held back when the backend fails", async () => {
    const lines = ["Let me look.\n", "<toolbridge_calls>\n<ru"].map((content) =>
      sse({ choices: [{ index: 0, delta: { content } }] }),
    );
    const source = Readable.from(
      (function* () {
        yield* lines;
        throw new Error("The backend went away");
      })(),
    );
    const reply = (await withSecondTry(source, {
      request: { messages },
      toolNames: ["run"],
      schemas: new Map(),
      send: () => Promise.reject(new Error("not needed")),
    })) as Readable;
    let text = "";
    await assert.rejects(async () => {
      for await (const chunk of reply) {
        text += String(chunk);
      }
    }, /went away/);
    assert.equal(text, lines.join(""));
  });
});
