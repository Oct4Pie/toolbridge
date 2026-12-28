import { expect } from "chai";
import { describe, it } from "mocha";

import {
  ResponsesRequestError,
  toChatRequest,
} from "../../../handlers/adapters/responses/request.js";

const weather = {
  type: "function",
  name: "get_weather",
  parameters: {
    type: "object",
    properties: { city: { type: "string" } },
  },
};

describe("Responses request conversion", () => {
  it("maps instructions and string input to messages", () => {
    const { body } = toChatRequest({
      model: "m",
      instructions: "Be brief.",
      input: "hi",
    });
    expect(body["messages"]).to.deep.equal([
      { role: "system", content: "Be brief." },
      { role: "user", content: "hi" },
    ]);
  });

  it("groups calls onto the assistant turn and maps outputs to tool messages", () => {
    const { body } = toChatRequest({
      model: "m",
      input: [
        { role: "developer", content: "rules" },
        { role: "user", content: [{ type: "input_text", text: "weather?" }] },
        { type: "reasoning", id: "rs_1", summary: [] },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Checking." }],
        },
        {
          type: "function_call",
          call_id: "call_1",
          name: "get_weather",
          arguments: '{"city":"Paris"}',
        },
        { type: "function_call_output", call_id: "call_1", output: "20C" },
      ],
    });
    expect(body["messages"]).to.deep.equal([
      { role: "system", content: "rules" },
      { role: "user", content: "weather?" },
      {
        role: "assistant",
        content: "Checking.",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "get_weather", arguments: '{"city":"Paris"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "20C" },
    ]);
  });

  it("keeps images as chat content parts", () => {
    const { body } = toChatRequest({
      model: "m",
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "what is this" },
            { type: "input_image", image_url: "data:image/png;base64,AA" },
          ],
        },
      ],
    });
    const [message] = body["messages"] as Array<{ content: unknown }>;
    expect(message?.content).to.deep.equal([
      { type: "text", text: "what is this" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
    ]);
  });

  it("keeps files that have an ID or data, and leaves out the rest", () => {
    const file = {
      filename: "a.pdf",
      file_data: "data:application/pdf;base64,AA==",
    };
    const { body } = toChatRequest({
      model: "m",
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "Read these." },
            { type: "input_file", ...file },
            { type: "input_file", file_id: "file_1" },
            { type: "input_file", filename: "empty.pdf" },
            { type: "input_image" },
            { type: "input_audio" },
          ],
        },
      ],
    });
    expect(body["messages"]).to.deep.equal([
      {
        role: "user",
        content: [
          { type: "text", text: "Read these." },
          { type: "file", file },
          { type: "file", file: { file_id: "file_1" } },
        ],
      },
    ]);
  });

  it("refuses input that isn't text or a list of items", () => {
    for (const input of [undefined, 5, {}, ["text"], [null]]) {
      expect(
        () => toChatRequest({ model: "m", input }),
        String(input),
      ).to.throw(ResponsesRequestError);
    }
  });

  it("turns custom and namespaced tools into function tools", () => {
    const { body, tools } = toChatRequest({
      model: "m",
      input: "x",
      tools: [
        weather,
        {
          type: "custom",
          name: "apply_patch",
          format: { type: "grammar", syntax: "lark", definition: "start: x" },
        },
        { type: "namespace", name: "crm", tools: [weather] },
        { type: "web_search" },
      ],
    });
    const names = (body["tools"] as Array<{ function: { name: string } }>).map(
      (tool) => tool.function.name,
    );
    expect(names).to.deep.equal([
      "get_weather",
      "apply_patch",
      "crm__get_weather",
    ]);
    expect(tools.get("apply_patch")).to.deep.equal({
      kind: "custom",
      name: "apply_patch",
    });
    expect(tools.get("crm__get_weather")).to.deep.include({
      namespace: "crm",
    });
  });

  it("replays custom tool calls as JSON arguments", () => {
    const { body } = toChatRequest({
      model: "m",
      input: [
        {
          type: "custom_tool_call",
          call_id: "c1",
          name: "apply_patch",
          input: "*** Begin Patch",
        },
        { type: "custom_tool_call_output", call_id: "c1", output: "ok" },
      ],
    });
    const [assistant] = body["messages"] as Array<{
      tool_calls: Array<{ function: { arguments: string } }>;
    }>;
    expect(assistant?.tool_calls[0]?.function.arguments).to.equal(
      '{"input":"*** Begin Patch"}',
    );
  });

  it("narrows tools for allowed_tools", () => {
    const { body } = toChatRequest({
      model: "m",
      input: "x",
      tools: [weather, { ...weather, name: "other" }],
      tool_choice: {
        type: "allowed_tools",
        mode: "required",
        tools: [{ type: "function", name: "other" }],
      },
    });
    expect(body["tool_choice"]).to.equal("required");
    expect(body["tools"]).to.have.length(1);
  });

  it("maps options", () => {
    const { body } = toChatRequest({
      model: "m",
      input: "x",
      stream: true,
      max_output_tokens: 99,
      reasoning: { effort: "low" },
      text: {
        format: {
          type: "json_schema",
          name: "out",
          schema: { type: "object" },
        },
      },
      tool_choice: { type: "function", name: "get_weather" },
      tools: [weather],
    });
    expect(body).to.deep.include({
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 99,
      reasoning_effort: "low",
      response_format: {
        type: "json_schema",
        json_schema: { name: "out", schema: { type: "object" } },
      },
      tool_choice: { type: "function", function: { name: "get_weather" } },
    });
  });

  it("rejects stateful requests", () => {
    expect(() =>
      toChatRequest({ model: "m", input: "x", previous_response_id: "resp_1" }),
    )
      .to.throw(ResponsesRequestError)
      .with.property("code", "previous_response_not_found");
    expect(() =>
      toChatRequest({
        model: "m",
        input: [{ type: "item_reference", id: "msg_1" }],
      }),
    ).to.throw(ResponsesRequestError);
    expect(() => toChatRequest({ input: "x" })).to.throw(/model/);
  });
});
