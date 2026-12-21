import { expect } from "chai";
import { describe, it } from "mocha";

import { fromChatCompletion } from "../../../handlers/adapters/responses/complete.js";
import { newContext } from "../../../handlers/adapters/responses/response.js";
import { ResponsesStream } from "../../../handlers/adapters/responses/stream.js";

import type { ChatOutput } from "../../../handlers/adapters/chatCapture.js";
import type { ToolMap } from "../../../handlers/adapters/responses/tools.js";

type Event = Record<string, unknown> & { type: string };

const tools: ToolMap = new Map([
  ["get_weather", { kind: "function", name: "get_weather" }],
  ["apply_patch", { kind: "custom", name: "apply_patch" }],
]);

function collect(): { out: ChatOutput; events: Event[]; ended: () => boolean } {
  const events: Event[] = [];
  let ended = false;
  const out: ChatOutput = {
    send: (text) => {
      const data = /^data: (.*)$/m.exec(text)?.[1] ?? "{}";
      events.push(JSON.parse(data) as Event);
      return true;
    },
    sendJson: () => undefined,
    end: () => {
      ended = true;
    },
  };
  return { out, events, ended: () => ended };
}

function chunk(delta: Record<string, unknown>, finish: string | null = null) {
  return { choices: [{ index: 0, delta, finish_reason: finish }] };
}

describe("Responses output", () => {
  it("converts a completion with text and calls", () => {
    const ctx = newContext({ model: "m" }, tools);
    const response = fromChatCompletion(ctx, {
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            content: "Sure.",
            tool_calls: [
              {
                id: "call_1",
                function: { name: "get_weather", arguments: "{}" },
              },
              {
                id: "call_2",
                function: {
                  name: "apply_patch",
                  arguments: '{"input":"*** Begin Patch"}',
                },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    });
    const output = response["output"] as Event[];
    expect(output.map((item) => item.type)).to.deep.equal([
      "message",
      "function_call",
      "custom_tool_call",
    ]);
    expect(output[2]).to.include({
      call_id: "call_2",
      input: "*** Begin Patch",
    });
    expect(response).to.include({ status: "completed", output_text: "Sure." });
    expect(response["usage"]).to.include({ input_tokens: 3, total_tokens: 7 });
  });

  it("marks length stops incomplete", () => {
    const response = fromChatCompletion(newContext({ model: "m" }, tools), {
      choices: [{ finish_reason: "length", message: { content: "cut" } }],
    });
    expect(response["status"]).to.equal("incomplete");
    expect(response["incomplete_details"]).to.deep.equal({
      reason: "max_output_tokens",
    });
  });

  it("streams text then calls in order", () => {
    const { out, events, ended } = collect();
    const stream = new ResponsesStream(newContext({ model: "m" }, tools), out);
    stream.chunk(chunk({ reasoning_content: "think" }));
    stream.chunk(chunk({ content: "Hel" }));
    stream.chunk(chunk({ content: "lo" }));
    stream.chunk(
      chunk({
        tool_calls: [
          {
            index: 0,
            id: "call_1",
            function: { name: "get_weather", arguments: '{"city"' },
          },
        ],
      }),
    );
    stream.chunk(
      chunk({ tool_calls: [{ index: 0, function: { arguments: ':"P"}' } }] }),
    );
    stream.chunk(chunk({}, "tool_calls"));
    stream.chunk({
      choices: [],
      usage: { prompt_tokens: 5, completion_tokens: 6 },
    });
    stream.done();

    expect(events.map((e) => e.type)).to.deep.equal([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.reasoning_text.delta",
      "response.reasoning_text.done",
      "response.output_item.done",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    expect(events.map((e) => e["sequence_number"])).to.deep.equal(
      events.map((_e, i) => i),
    );
    const completed = events.at(-1)?.["response"] as Record<string, unknown>;
    const output = completed["output"] as Event[];
    expect(output.map((item) => item.type)).to.deep.equal([
      "reasoning",
      "message",
      "function_call",
    ]);
    expect(output[2]).to.include({
      arguments: '{"city":"P"}',
      call_id: "call_1",
    });
    expect(completed["usage"]).to.include({
      input_tokens: 5,
      total_tokens: 11,
    });
    expect(ended()).to.equal(true);
  });

  it("emits custom tool input at the end of the call", () => {
    const { out, events } = collect();
    const stream = new ResponsesStream(newContext({ model: "m" }, tools), out);
    stream.chunk(
      chunk({
        tool_calls: [
          {
            index: 0,
            id: "c1",
            function: { name: "apply_patch", arguments: '{"input":"abc"}' },
          },
        ],
      }),
    );
    stream.chunk(chunk({}, "tool_calls"));
    stream.done();
    const types = events.map((e) => e.type);
    expect(types).to.include.members([
      "response.custom_tool_call_input.delta",
      "response.custom_tool_call_input.done",
    ]);
    const done = events.find((e) => e.type === "response.output_item.done");
    expect(done?.["item"]).to.include({
      type: "custom_tool_call",
      call_id: "c1",
      input: "abc",
    });
  });

  it("fails a stream that ends without a finish reason", () => {
    const { out, events, ended } = collect();
    const stream = new ResponsesStream(newContext({ model: "m" }, tools), out);
    stream.chunk(chunk({ content: "partial" }));
    stream.done();
    const types = events.map((e) => e.type);
    expect(types.slice(-2)).to.deep.equal([
      "response.output_item.done",
      "response.failed",
    ]);
    expect(types).to.not.include("response.completed");
    const response = events.at(-1)?.["response"] as Record<string, unknown>;
    expect(response["error"]).to.deep.equal({
      code: "server_error",
      message: "Backend stream ended unexpectedly",
    });
    expect(ended()).to.equal(true);
  });

  it("fails the response on a stream error", () => {
    const { out, events, ended } = collect();
    const stream = new ResponsesStream(newContext({ model: "m" }, tools), out);
    stream.chunk(chunk({ content: "partial" }));
    stream.chunk({ error: { message: "upstream died" } });
    stream.done();
    const last = events.at(-1);
    expect(last?.type).to.equal("response.failed");
    expect(
      (last?.["response"] as Record<string, unknown>)["error"],
    ).to.deep.equal({ code: "server_error", message: "upstream died" });
    expect(events.filter((e) => e.type === "response.failed")).to.have.length(
      1,
    );
    expect(ended()).to.equal(true);
  });
});
