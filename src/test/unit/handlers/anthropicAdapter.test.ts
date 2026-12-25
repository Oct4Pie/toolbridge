import { expect } from "chai";
import { describe, it } from "mocha";

import {
  estimateInputTokens,
  MessagesRequestError,
  toChatRequest,
} from "../../../handlers/adapters/anthropicRequest.js";
import {
  anthropicError,
  toMessage,
} from "../../../handlers/adapters/anthropicResponse.js";
import { MessageStream } from "../../../handlers/adapters/anthropicStream.js";

const weatherTool = {
  name: "get_weather",
  description: "Weather by city",
  input_schema: {
    type: "object",
    properties: { city: { type: "string" } },
    required: ["city"],
  },
};

function events(text: string): Array<{ event: string; data: any }> {
  return text
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => {
      const [eventLine, dataLine] = frame.split("\n");
      return {
        event: (eventLine ?? "").replace("event: ", ""),
        data: JSON.parse((dataLine ?? "").replace("data: ", "")),
      };
    });
}

function recorder() {
  const out = { text: "", opened: 0 };
  const sink = {
    open: () => {
      out.opened += 1;
    },
    send: (text: string) => {
      out.text += text;
    },
  };
  return { out, sink };
}

describe("Anthropic Messages request conversion", () => {
  it("maps system, tools, tool history and options", () => {
    const chat = toChatRequest({
      model: "m",
      max_tokens: 256,
      stream: true,
      system: [
        { type: "text", text: "x-anthropic-billing-header: cc_version=1" },
        {
          type: "text",
          text: "Be brief.",
          cache_control: { type: "ephemeral" },
        },
      ],
      tools: [weatherTool, { type: "web_search_20260318", name: "web_search" }],
      tool_choice: { type: "any", disable_parallel_tool_use: true },
      stop_sequences: ["END"],
      output_config: { effort: "xhigh" },
      metadata: { user_id: '{"session":"s"}' },
      messages: [
        { role: "user", content: "Weather in Paris?" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hmm", signature: "sig" },
            { type: "text", text: "Checking." },
            {
              type: "tool_use",
              id: "toolu_1",
              name: "get_weather",
              input: { city: "Paris" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: [{ type: "text", text: "21C" }],
            },
            { type: "text", text: "Thanks" },
          ],
        },
        { role: "system", content: "Answer in French." },
      ],
    });

    expect(chat).to.deep.include({
      model: "m",
      max_completion_tokens: 256,
      stop: ["END"],
      stream: true,
      stream_options: { include_usage: true },
      tool_choice: "required",
      parallel_tool_calls: false,
      reasoning_effort: "high",
    });
    expect(chat["tools"]).to.deep.equal([
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Weather by city",
          parameters: weatherTool.input_schema,
        },
      },
    ]);
    expect(chat["messages"]).to.deep.equal([
      { role: "system", content: "Be brief." },
      { role: "user", content: "Weather in Paris?" },
      {
        role: "assistant",
        content: "Checking.",
        tool_calls: [
          {
            id: "toolu_1",
            type: "function",
            function: { name: "get_weather", arguments: '{"city":"Paris"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "toolu_1", content: "21C" },
      { role: "user", content: "Thanks" },
      { role: "system", content: "Answer in French." },
    ]);
    expect(chat).to.not.have.property("metadata");
  });

  it("converts images, documents and error results", () => {
    const chat = toChatRequest({
      model: "m",
      max_tokens: 10,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: "AAAA" },
            },
            {
              type: "document",
              title: "notes",
              source: { type: "text", media_type: "text/plain", data: "hello" },
            },
            {
              type: "tool_result",
              tool_use_id: "t",
              content: "boom",
              is_error: true,
            },
          ],
        },
      ],
      tool_choice: { type: "tool", name: "x" },
    });
    expect(chat["messages"]).to.deep.equal([
      { role: "tool", tool_call_id: "t", content: "Error: boom" },
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,AAAA" },
          },
          { type: "text", text: "notes\nhello" },
        ],
      },
    ]);
    expect(chat).to.not.have.property("tool_choice");
    expect(chat).to.not.have.property("stream_options");
  });

  it("rejects a request without messages", () => {
    expect(() => toChatRequest({ model: "m", max_tokens: 1 })).to.throw(
      MessagesRequestError,
    );
  });

  it("estimates input tokens", () => {
    expect(
      estimateInputTokens({
        messages: [{ role: "user", content: "x".repeat(400) }],
      }),
    ).to.be.greaterThan(100);
  });
});

describe("Anthropic Messages responses", () => {
  it("converts a completion with tool calls", () => {
    const message = toMessage(
      {
        choices: [
          {
            message: {
              role: "assistant",
              content: "Let me check.",
              tool_calls: [
                {
                  id: "call.1",
                  type: "function",
                  function: {
                    name: "get_weather",
                    arguments: '{"city":"Paris"}',
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 7 },
      },
      "m",
      3,
    );
    expect(message).to.deep.include({
      type: "message",
      role: "assistant",
      model: "m",
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: {
        input_tokens: 12,
        output_tokens: 7,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    });
    expect(message["content"]).to.deep.equal([
      { type: "text", text: "Let me check." },
      {
        type: "tool_use",
        id: "call_1",
        name: "get_weather",
        input: { city: "Paris" },
      },
    ]);
  });

  it("maps errors by status", () => {
    const error = anthropicError(429, { error: { message: "slow down" } });
    expect(error["type"]).to.equal("error");
    expect(error["error"]).to.deep.equal({
      type: "rate_limit_error",
      message: "slow down",
    });
    expect(anthropicError(503, { error: "down" })["error"]).to.deep.equal({
      type: "api_error",
      message: "down",
    });
  });
});

describe("Anthropic Messages stream encoding", () => {
  it("emits text then a streamed tool_use block", () => {
    const { out, sink } = recorder();
    const stream = new MessageStream(sink, "m", 5);
    stream.chunk({
      choices: [{ index: 0, delta: { role: "assistant", content: "" } }],
    });
    stream.chunk({ choices: [{ index: 0, delta: { content: "Hi" } }] });
    stream.chunk({
      choices: [{ index: 0, delta: { reasoning_content: "secret" } }],
    });
    stream.chunk({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                function: { name: "get_weather", arguments: '{"city":' },
              },
            ],
          },
        },
      ],
    });
    stream.chunk({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }],
          },
        },
      ],
    });
    stream.chunk({
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    });
    stream.chunk({
      choices: [],
      usage: { prompt_tokens: 9, completion_tokens: 4 },
    });
    stream.end();
    stream.end();

    const list = events(out.text);
    expect(out.opened).to.equal(1);
    expect(list.map((e) => e.event)).to.deep.equal([
      "message_start",
      "ping",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect(list[2]?.data.content_block).to.deep.equal({
      type: "text",
      text: "",
    });
    expect(list[5]?.data).to.deep.equal({
      type: "content_block_start",
      index: 1,
      content_block: {
        type: "tool_use",
        id: "call_1",
        name: "get_weather",
        input: {},
      },
    });
    expect(list[7]?.data.delta).to.deep.equal({
      type: "input_json_delta",
      partial_json: '"Paris"}',
    });
    expect(list[9]?.data).to.deep.equal({
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: {
        input_tokens: 9,
        output_tokens: 4,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    });
    expect(out.text).to.not.include("secret");
  });

  it("ends normally once a finish_reason was seen", () => {
    const { out, sink } = recorder();
    const stream = new MessageStream(sink, "m", 1);
    stream.chunk({ choices: [{ index: 0, delta: { content: "ok" } }] });
    stream.chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    stream.end();
    const list = events(out.text);
    expect(list.map((e) => e.event).slice(-2)).to.deep.equal([
      "message_delta",
      "message_stop",
    ]);
    expect(list.at(-2)?.data.delta.stop_reason).to.equal("end_turn");
  });

  it("reports a cut stream as an error so the client retries", () => {
    const cut = recorder();
    const stream = new MessageStream(cut.sink, "m", 1);
    stream.chunk({ choices: [{ index: 0, delta: { content: "partial" } }] });
    stream.end();
    const list = events(cut.out.text);
    expect(list.map((e) => e.event)).to.not.include("message_stop");
    expect(list.map((e) => e.event)).to.not.include("message_delta");
    expect(list.at(-1)).to.deep.equal({
      event: "error",
      data: {
        type: "error",
        error: {
          type: "api_error",
          message: "Backend stream ended unexpectedly",
        },
      },
    });

    const empty = recorder();
    new MessageStream(empty.sink, "m", 1).end();
    expect(events(empty.out.text).map((e) => e.event)).to.deep.equal([
      "message_start",
      "ping",
      "error",
    ]);
  });

  it("reports upstream error chunks as error events", () => {
    const failed = recorder();
    const stream = new MessageStream(failed.sink, "m", 1);
    stream.chunk({ error: { message: "upstream died" } });
    stream.end();
    const last = events(failed.out.text).at(-1);
    expect(last?.event).to.equal("error");
    expect(last?.data.error).to.deep.equal({
      type: "api_error",
      message: "upstream died",
    });
  });

  it("keys index-less tool calls by id", () => {
    const { out, sink } = recorder();
    const stream = new MessageStream(sink, "m", 1);
    stream.chunk({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { id: "a", function: { name: "f", arguments: "{}" } },
              { id: "b", function: { name: "g", arguments: { x: 1 } } },
            ],
          },
        },
      ],
    });
    stream.chunk({
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    });
    stream.end();
    const starts = events(out.text).filter(
      (e) => e.event === "content_block_start",
    );
    expect(starts.map((e) => e.data.content_block.name)).to.deep.equal([
      "f",
      "g",
    ]);
    expect(out.text).to.include('"partial_json":"{\\"x\\":1}"');
  });
});
