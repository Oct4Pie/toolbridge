import assert from "node:assert/strict";
import { PassThrough, Readable } from "node:stream";

import axios, { AxiosHeaders } from "axios";

import ollamaGenerateHandler from "../../../handlers/ollamaGenerateHandler.js";
import { configService } from "../../../services/index.js";

import type { Request, Response } from "express";

const PNG = "iVBORw0KGgoAAAANSUhEUg==";

type Backend = "openai" | "ollama";
type Body = Record<string, unknown>;

const CHAT_REPLIES: Record<Backend, unknown> = {
  openai: {
    id: "c1",
    object: "chat.completion",
    created: 1,
    model: "m",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "ok" },
        finish_reason: "stop",
      },
    ],
  },
  ollama: {
    model: "m",
    created_at: "2026-01-01T00:00:00Z",
    message: { role: "assistant", content: "ok" },
    done: true,
    done_reason: "stop",
  },
};

const GENERATED = {
  model: "m",
  created_at: "2026-01-01T00:00:00Z",
  response: "ok",
  thinking: "hm",
  done: true,
  done_reason: "stop",
  context: [1, 2],
  eval_count: 4,
};

const GENERATED_LINES = [
  { model: "m", response: "", thinking: "hm", done: false },
  { model: "m", response: "ok", done: false },
  { model: "m", response: "", done: true, context: [1, 2], eval_count: 4 },
];

const TOOL = {
  type: "function",
  function: { name: "read", parameters: { type: "object", properties: {} } },
};

interface Exchange {
  path?: string;
  /** What the backend got, if anything. */
  sent?: Body;
  status: number;
  reply?: unknown;
}

function backendReply(backend: Backend, path: string, stream: unknown) {
  if (stream === true) {
    return Readable.from(
      GENERATED_LINES.map((line) => `${JSON.stringify(line)}\n`),
    );
  }
  return path.endsWith("/api/generate") ? GENERATED : CHAT_REPLIES[backend];
}

/** Posts to the /api/generate handler, and reads a streamed reply to its end. */
async function generate(
  backend: Backend,
  body: Body,
  mediaPolicy: "pass" | "strip" = "pass",
): Promise<Exchange> {
  const exchange: Exchange = { status: 200 };
  const sink = new PassThrough();
  let output = "";
  sink.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const ended = new Promise((resolve) => sink.on("end", resolve));
  const res = Object.assign(sink, {
    headersSent: false,
    setHeader: () => res,
    status: (status: number) => {
      exchange.status = status;
      return res;
    },
    json: (reply: unknown) => {
      exchange.reply = reply;
      return res;
    },
  });

  const adapter = axios.defaults.adapter;
  const { getBackendMode, getMediaPolicy, getOllamaBackendUrl } = configService;
  try {
    configService.getBackendMode = () => backend;
    configService.getMediaPolicy = () => mediaPolicy;
    configService.getOllamaBackendUrl = () => "http://127.0.0.1:1";
    axios.defaults.adapter = async (config) => {
      const path = new URL(String(config.url)).pathname;
      const sent = JSON.parse(String(config.data)) as Body;
      Object.assign(exchange, { path, sent });
      return {
        data: backendReply(backend, path, sent["stream"]),
        status: 200,
        statusText: "OK",
        headers: new AxiosHeaders(),
        config,
      };
    };
    await ollamaGenerateHandler(
      {
        body: { model: "m", stream: false, ...body },
        headers: {},
        url: "/api/generate",
      } as unknown as Request,
      res as unknown as Response,
    );
    if (exchange.reply === undefined) {
      await ended;
      exchange.reply = output
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Body);
    }
  } finally {
    Object.assign(configService, {
      getBackendMode,
      getMediaPolicy,
      getOllamaBackendUrl,
    });
    if (adapter) {
      axios.defaults.adapter = adapter;
    } else {
      delete axios.defaults.adapter;
    }
  }
  return exchange;
}

describe("/api/generate with an OpenAI backend", () => {
  it("ignores the prompt options when they are empty", async () => {
    const { status, sent } = await generate("openai", {
      prompt: "Hi",
      messages: [],
      raw: false,
      suffix: "",
      template: "",
      context: [],
    });
    assert.equal(status, 200);
    assert.deepEqual(sent?.["messages"], [{ role: "user", content: "Hi" }]);
  });

  for (const [name, value] of Object.entries({
    raw: true,
    suffix: "return 1",
    template: "{{ .Prompt }}",
    context: [1, 2],
  })) {
    it(`refuses ${name}, which a chat can't carry`, async () => {
      const body = { prompt: "Hi", [name]: value };
      const { sent, status, reply } = await generate("openai", body);
      assert.equal(sent, undefined);
      assert.equal(status, 400);
      assert.ok(
        (reply as { message: string }).message.startsWith(
          `"${name}" can't be used here`,
        ),
      );
    });
  }

  const loads: Array<[string, Body, string]> = [
    ["no prompt", {}, "load"],
    ["an empty prompt", { prompt: "", stream: true, keep_alive: -1 }, "load"],
    ["keep_alive: 0", { prompt: "", keep_alive: 0 }, "unload"],
    ['keep_alive: "0s"', { prompt: "", keep_alive: "0s" }, "unload"],
  ];
  for (const [name, body, reason] of loads) {
    it(`answers a request to ${reason} the model: ${name}`, async () => {
      const { sent, status, reply } = await generate("openai", body);
      const { created_at: _now, ...rest } = reply as Body;
      assert.equal(sent, undefined);
      assert.equal(status, 200);
      assert.deepEqual(rest, {
        model: "m",
        response: "",
        done: true,
        done_reason: reason,
      });
    });
  }
});

describe("/api/generate with an Ollama backend", () => {
  const cases: Array<[string, Body]> = [
    ["a prompt", { prompt: "Hi" }],
    [
      "a system prompt and images",
      { prompt: "Hi", system: "Answer in French", images: [PNG] },
    ],
    ["raw", { prompt: "<s>Hi", raw: true }],
    ["suffix", { prompt: "def f(", suffix: "return 1" }],
    ["template", { prompt: "Hi", template: "{{ .Prompt }}" }],
    ["context", { prompt: "Hi", context: [1, 2] }],
    [
      "options",
      { prompt: "Hi", think: true, format: "json", options: { stop: ["END"] } },
    ],
    ["no prompt, to load the model", {}],
    ["an empty prompt, to unload the model", { prompt: "", keep_alive: 0 }],
  ];
  for (const [name, body] of cases) {
    it(`sends the request as it is: ${name}`, async () => {
      const { path, sent } = await generate("ollama", body);
      assert.equal(path, "/api/generate");
      assert.deepEqual(sent, { model: "m", stream: false, ...body });
    });
  }

  it("returns Ollama's reply, with its context and thinking", async () => {
    const { reply } = await generate("ollama", { prompt: "Hi" });
    assert.deepEqual(reply, GENERATED);
  });

  it("returns them when streaming too", async () => {
    const { reply } = await generate("ollama", { prompt: "Hi", stream: true });
    const [thinking, text, done] = reply as Body[];
    assert.equal(thinking?.["thinking"], "hm");
    assert.equal(text?.["response"], "ok");
    assert.equal(done?.["done"], true);
    assert.deepEqual(done?.["context"], [1, 2]);
  });

  it("sends a request with tools as a chat", async () => {
    const body = { prompt: "Hi", system: "Be brief", tools: [TOOL] };
    const { path, sent } = await generate("ollama", body);
    assert.equal(path, "/api/chat");
    assert.equal((sent?.["messages"] as unknown[]).length, 2);
  });

  it("sends images as a chat if media.policy may replace them", async () => {
    const body = { prompt: "Describe", images: [PNG] };
    const { path, sent } = await generate("ollama", body, "strip");
    assert.equal(path, "/api/chat");
    assert.deepEqual(sent?.["messages"], [
      { role: "user", content: "Describe", images: [PNG] },
    ]);
  });

  it("refuses raw together with tools", async () => {
    const body = { prompt: "Hi", raw: true, tools: [TOOL] };
    const { sent, status, reply } = await generate("ollama", body);
    assert.equal(sent, undefined);
    assert.equal(status, 400);
    assert.equal(
      (reply as { message: string }).message,
      '"raw" can\'t be used together with tools or messages',
    );
  });
});
