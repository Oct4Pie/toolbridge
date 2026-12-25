import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";

import axios, { AxiosHeaders } from "axios";
import express from "express";
import { after, afterEach, before, describe, it } from "mocha";

import { messagesHandler } from "../../../handlers/adapters/messages.js";

import type { AddressInfo } from "node:net";

interface Block {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
}

interface StreamEvent {
  type: string;
  index: number;
  content_block: Block;
  delta: Block;
}

const tools = [
  {
    name: "run",
    input_schema: { type: "object", properties: { cmd: { type: "string" } } },
  },
];
const CALL = "<toolbridge_calls><run><cmd>ls</cmd></run></toolbridge_calls>";
const SUMMARIZED = { type: "adaptive", display: "summarized" };

const chunk = (delta: object, finish: string | null = null): string =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

describe("The model's thinking on /v1/messages", () => {
  const adapter = axios.defaults.adapter;
  let server: Server;
  let base = "";
  let sent = "";

  before(async () => {
    const app = express().use(express.json());
    app.post("/v1/messages", messagesHandler);
    server = createServer(app).listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.close();
  });

  afterEach(() => {
    if (adapter) {
      axios.defaults.adapter = adapter;
    }
  });

  function backend(data: () => unknown): void {
    axios.defaults.adapter = async (config) => {
      sent = String(config.data);
      return {
        data: data(),
        status: 200,
        statusText: "OK",
        headers: {},
        config: { ...config, headers: new AxiosHeaders() },
      };
    };
  }

  async function post(body: object): Promise<Response> {
    return fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "m",
        max_tokens: 9,
        tools,
        messages: [{ role: "user", content: "hi" }],
        ...body,
      }),
    });
  }

  async function whole(message: object, body: object): Promise<Block[]> {
    backend(() => ({
      choices: [
        {
          index: 0,
          message: { role: "assistant", ...message },
          finish_reason: "stop",
        },
      ],
    }));
    const reply = (await (await post(body)).json()) as { content: Block[] };
    return reply.content;
  }

  async function streamed(
    chunks: string[],
    body: object,
  ): Promise<StreamEvent[]> {
    backend(() =>
      Readable.from([...chunks, chunk({}, "stop"), "data: [DONE]\n\n"]),
    );
    const text = await (await post({ stream: true, ...body })).text();
    return text
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as StreamEvent)
      .filter((event) => event.type.startsWith("content_block"));
  }

  /** The blocks that a client puts together from the events. */
  function blocksOf(events: StreamEvent[]): string[] {
    const blocks: string[] = [];
    for (const { type, index, content_block, delta } of events) {
      if (type === "content_block_start") {
        blocks[index] = `${content_block.type}:`;
      } else if (type === "content_block_delta") {
        blocks[index] += delta.thinking ?? delta.text ?? "";
      }
    }
    return blocks.map((block) => block.trim());
  }

  for (const field of ["reasoning_content", "reasoning"]) {
    it(`puts ${field} in a block before the text`, async () => {
      const content = await whole(
        { content: "Hello", [field]: "Let me see." },
        { thinking: SUMMARIZED },
      );
      assert.deepEqual(content, [
        { type: "thinking", thinking: "Let me see.", signature: "" },
        { type: "text", text: "Hello" },
      ]);
    });
  }

  it("streams the thinking as it comes, before a tool call", async () => {
    const events = await streamed(
      [
        chunk({ role: "assistant", content: "" }),
        chunk({ reasoning_content: "Let me " }),
        chunk({ reasoning_content: "see." }),
        chunk({ content: CALL }),
      ],
      { thinking: SUMMARIZED },
    );
    assert.deepEqual(events.slice(0, 5), [
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "Let me " },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "see." },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "" },
      },
      { type: "content_block_stop", index: 0 },
    ]);
    assert.deepEqual(blocksOf(events), ["thinking:Let me see.", "tool_use:"]);
  });

  it("keeps thinking that shares a chunk with the text", async () => {
    const events = await streamed(
      [
        chunk({ reasoning_content: "Let me " }),
        chunk({ reasoning_content: "see.", content: "Hello" }),
        chunk({ content: " there" }),
      ],
      { thinking: SUMMARIZED },
    );
    assert.deepEqual(blocksOf(events), [
      "thinking:Let me see.",
      "text:Hello there",
    ]);
  });

  it("starts a new block for thinking that comes after text", async () => {
    const events = await streamed(
      [
        chunk({ reasoning_content: "One" }),
        chunk({ content: "Hello" }),
        chunk({ reasoning_content: "Two" }),
        chunk({ content: "Bye" }),
      ],
      { thinking: SUMMARIZED },
    );
    assert.deepEqual(blocksOf(events), [
      "thinking:One",
      "text:Hello",
      "thinking:Two",
      "text:Bye",
    ]);
  });

  const requests: [string, object, boolean][] = [
    ["adaptive", { thinking: { type: "adaptive" } }, true],
    ["enabled", { thinking: { type: "enabled", budget_tokens: 1024 } }, true],
    ["no thinking field", {}, false],
    ["disabled", { thinking: { type: "disabled" } }, false],
    ["omitted", { thinking: { ...SUMMARIZED, display: "omitted" } }, false],
    ["updates", { thinking: { ...SUMMARIZED, display: "updates" } }, false],
  ];
  for (const [name, body, shown] of requests) {
    it(`${shown ? "shows" : "leaves out"} the thinking with ${name}`, async () => {
      const expected = shown ? ["thinking", "text"] : ["text"];
      const message = { content: "Hello", reasoning_content: "Hmm" };
      const content = await whole(message, body);
      assert.deepEqual(
        content.map(({ type }) => type),
        expected,
      );
      const events = await streamed([chunk(message)], body);
      assert.deepEqual(
        blocksOf(events).map((block) => block.split(":")[0]),
        expected,
      );
    });
  }

  it("doesn't send the thinking back to the backend", async () => {
    const thinking = { type: "thinking", thinking: "Secret", signature: "" };
    const content = await whole(
      { content: "Hello" },
      {
        thinking: SUMMARIZED,
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: [thinking, { type: "text", text: "Hello" }],
          },
          { role: "user", content: "again" },
        ],
      },
    );
    assert.deepEqual(content, [{ type: "text", text: "Hello" }]);
    assert.ok(sent.includes("again") && !sent.includes("Secret"));
  });
});
