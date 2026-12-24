import assert from "node:assert/strict";

import axios, { AxiosHeaders } from "axios";

import { messagesHandler } from "../../../handlers/adapters/messages.js";
import { responsesHandler } from "../../../handlers/adapters/responses/index.js";
import chatCompletionsHandler from "../../../handlers/chatHandler.js";
import { configService } from "../../../services/index.js";
import { moveToolAttachments } from "../../../translation/utils/toolAttachments.js";

type Backend = "openai" | "ollama";
type Json = Record<string, unknown>;
interface Sent {
  role: string;
  content: string | Json[];
  images?: string[];
}

const DATA = "iVBORw0KGgo=";
const URL = `data:image/png;base64,${DATA}`;
const LINK = "https://example.com/a.png";
const imagePart = (url = URL): Json => ({
  type: "image_url",
  image_url: { url },
});
const MARKED = [
  { type: "text", text: "[attachment 1, from a tool result]" },
  imagePart(),
];

const call = (id: string): Json => ({
  id,
  type: "function",
  function: { name: "shot", arguments: "{}" },
});

/** Each API's way to say: take a screenshot, here it is, what is on it? */
const requests: Record<string, Json> = {
  "/v1/messages": {
    max_tokens: 5,
    messages: [
      { role: "user", content: "Look" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "a", name: "shot", input: {} }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "a",
            content: [
              { type: "text", text: "Done" },
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: DATA },
              },
            ],
          },
          { type: "text", text: "What is it?" },
        ],
      },
    ],
  },
  "/v1/responses": {
    input: [
      { role: "user", content: "Look" },
      { type: "function_call", call_id: "a", name: "shot", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: "a",
        output: [
          { type: "input_text", text: "Done" },
          { type: "input_image", image_url: URL },
        ],
      },
      { role: "user", content: "What is it?" },
    ],
  },
  "/v1/chat/completions": {
    messages: [
      { role: "user", content: "Look" },
      { role: "assistant", content: null, tool_calls: [call("a")] },
      {
        role: "tool",
        tool_call_id: "a",
        content: [{ type: "text", text: "Done" }, imagePart()],
      },
      { role: "user", content: "What is it?" },
    ],
  },
  "/api/chat": {
    messages: [
      { role: "user", content: "Look" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ function: { name: "shot", arguments: {} } }],
      },
      { role: "tool", tool_name: "shot", content: "Done", images: [DATA] },
      { role: "user", content: "What is it?" },
    ],
  },
};

const handlers: Record<string, unknown> = {
  "/v1/messages": messagesHandler,
  "/v1/responses": responsesHandler(chatCompletionsHandler),
};

describe("Images in tool results", () => {
  const originals = {
    adapter: axios.defaults.adapter,
    getBackendMode: configService.getBackendMode,
    getMediaPolicy: configService.getMediaPolicy,
  };
  let reply: { status: number; body: unknown };

  afterEach(() => {
    configService.getBackendMode = originals.getBackendMode;
    configService.getMediaPolicy = originals.getMediaPolicy;
    if (originals.adapter) {
      axios.defaults.adapter = originals.adapter;
    } else {
      delete axios.defaults.adapter;
    }
  });

  /** The messages the backend gets for a request, or none. */
  async function send(
    path: string,
    body: Json,
    { backend, native }: { backend: Backend; native: boolean },
  ): Promise<Sent[]> {
    let sent: Sent[] = [];
    configService.getBackendMode = () => backend;
    axios.defaults.adapter = async (config) => {
      sent = (JSON.parse(String(config.data)) as { messages: Sent[] }).messages;
      const message = { role: "assistant", content: "ok" };
      return {
        data: { choices: [{ message }], message, done: true },
        status: 200,
        statusText: "OK",
        headers: new AxiosHeaders(),
        config,
      };
    };
    reply = { status: 200, body: undefined };
    const res = {
      locals: {},
      headersSent: false,
      setHeader: () => res,
      once: () => res,
      on: () => res,
      write: () => true,
      end: () => res,
      status: (status: number) => {
        reply.status = status;
        return res;
      },
      json: (json: unknown) => {
        reply.body = json;
        return res;
      },
    };
    const handler = (handlers[path] ??
      chatCompletionsHandler) as typeof chatCompletionsHandler;
    await handler(
      {
        body: structuredClone({ model: "m", ...body }),
        headers: { "x-toolbridge-pass-tools": String(native) },
        url: path,
        path,
      } as unknown as Parameters<typeof handler>[0],
      res as unknown as Parameters<typeof handler>[1],
    );
    return sent;
  }

  for (const [path, body] of Object.entries(requests)) {
    for (const native of [true, false]) {
      const tools = native ? "native tools" : "XML tools";

      it(`${path} to Ollama, ${tools}`, async () => {
        const sent = await send(path, body, { backend: "ollama", native });
        const [result, question] = sent.slice(-2);
        assert.equal(result?.role, native ? "tool" : "user");
        assert.match(String(result.content), /Done\n\[attachment 1\]/);
        assert.equal(question?.role, "user");
        assert.equal(
          question.content,
          "[attachment 1, from a tool result]\nWhat is it?",
        );
        assert.deepEqual(question.images, [DATA]);
      });

      // Here the backend gets what the client sent.
      if (path === "/v1/chat/completions" && native) {
        continue;
      }
      it(`${path} to an OpenAI backend, ${tools}`, async () => {
        const sent = await send(path, body, { backend: "openai", native });
        const [result, question] = sent.slice(-2);
        assert.equal(result?.role, native ? "tool" : "user");
        assert.match(String(result.content), /Done\n\[attachment 1\]/);
        assert.deepEqual(question, {
          role: "user",
          content: [...MARKED, { type: "text", text: "What is it?" }],
        });
      });
    }
  }

  it("passes chat requests with native tools on unchanged", async () => {
    const body = requests["/v1/chat/completions"] ?? {};
    const sent = await send("/v1/chat/completions", body, {
      backend: "openai",
      native: true,
    });
    assert.deepEqual(sent.slice(2), (body["messages"] as Json[]).slice(2));
  });

  it("keeps the results of parallel calls together", () => {
    const tool = (id: string, content: unknown) => ({
      role: "tool",
      tool_call_id: id,
      content,
    });
    const assistant = { role: "assistant", content: "ok" };
    const other = imagePart("data:image/png;base64,BBBB");
    assert.deepEqual(
      moveToolAttachments([
        tool("a", [imagePart()]),
        tool("b", "text"),
        tool("c", [{ type: "text", text: "see" }, other]),
        assistant,
        tool("d", [imagePart()]),
      ]),
      [
        tool("a", "[attachment 1]"),
        tool("b", "text"),
        tool("c", "see\n[attachment 2]"),
        {
          role: "user",
          content: [
            ...MARKED,
            { type: "text", text: "[attachment 2, from a tool result]" },
            other,
          ],
        },
        assistant,
        tool("d", "[attachment 3]"),
        {
          role: "user",
          content: [
            { type: "text", text: "[attachment 3, from a tool result]" },
            imagePart(),
          ],
        },
      ],
    );
  });

  it("keeps the text of documents and search results", async () => {
    const text = (data: string) => [{ type: "text", text: data }];
    const pdf = { type: "base64", media_type: "application/pdf", data: "AA" };
    const content = [
      { type: "document", source: { type: "text", data: "Notes" } },
      { type: "document", source: pdf },
      { type: "search_result", content: text("Found") },
    ];
    const sent = await send(
      "/v1/messages",
      {
        max_tokens: 5,
        messages: [
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "a", content }],
          },
        ],
      },
      { backend: "openai", native: true },
    );
    assert.deepEqual(
      sent.map((message) => message.content),
      ["Notes\n[document omitted: PDF]\nFound"],
    );
  });

  it("marks a failed call that returned an image", async () => {
    const content = [
      {
        type: "tool_result",
        tool_use_id: "a",
        is_error: true,
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: DATA },
          },
        ],
      },
    ];
    const sent = await send(
      "/v1/messages",
      { max_tokens: 5, messages: [{ role: "user", content }] },
      { backend: "openai", native: true },
    );
    assert.equal(sent[0]?.content, "Error:\n[attachment 1]");
    assert.deepEqual(sent[1]?.content, MARKED);
  });

  describe("Links to images, with an Ollama backend", () => {
    const ollama = { backend: "ollama", native: true } as const;
    const body = {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "Look" }, imagePart(LINK)],
        },
      ],
    };

    it("are an error by default", async () => {
      configService.getMediaPolicy = () => "pass";
      const sent = await send("/v1/chat/completions", body, ollama);
      assert.deepEqual(sent, []);
      assert.equal(reply.status, 400);
      assert.match(JSON.stringify(reply.body), /takes image data, not links/);
    });

    it('leave a note with media.policy "strip"', async () => {
      configService.getMediaPolicy = () => "strip";
      const sent = await send("/v1/chat/completions", body, ollama);
      assert.deepEqual(sent, [
        {
          role: "user",
          content:
            "Look\n[1 image omitted: Ollama takes image data, not links]",
        },
      ]);
    });

    it("leave a note if they come from a tool", async () => {
      configService.getMediaPolicy = () => "pass";
      const tool = { role: "tool", tool_call_id: "a" };
      const sent = await send(
        "/v1/chat/completions",
        { messages: [{ ...tool, content: [imagePart(LINK)] }] },
        ollama,
      );
      assert.match(String(sent.at(-1)?.content), /image omitted/);
    });

    it("reach other backends", async () => {
      const sent = await send("/v1/chat/completions", body, {
        ...ollama,
        backend: "openai",
      });
      assert.deepEqual(sent, body.messages);
    });
  });
});
