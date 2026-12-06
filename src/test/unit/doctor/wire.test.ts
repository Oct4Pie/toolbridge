import assert from "node:assert/strict";
import fc from "fast-check";
import { inspect } from "../../../doctor/doctor.js";
import { probesFor, requestBody } from "../../../doctor/probes.js";
import { decode, events } from "../../../doctor/wire.js";

const required = probesFor("chat")[0]!;
const first = probesFor("responses")[0]!;
const codex = probesFor("responses").slice(-2);
const asSse = (...messages: unknown[]) =>
  messages
    .map((message) => `data: ${JSON.stringify(message)}\r\n\r\n`)
    .join("");
const structured = (
  name = "get_weather",
  args = '{"city":"Oslo"}',
  stop = "tool_calls",
) =>
  JSON.stringify({
    choices: [
      {
        message: { tool_calls: [{ function: { name, arguments: args } }] },
        finish_reason: stop,
      },
    ],
  });
const reasoning =
  "<tool_call>\n<function=get_weather>\n<parameter=city>Oslo</parameter>\n</function>\n</tool_call>";

describe("Doctor wire fixtures", () => {
  it("accepts exact Chat Completions calls", () => {
    assert.equal(
      inspect("chat", required, decode("chat", false, structured())).verdict,
      "pass",
    );
  });

  for (const [label, expected, wire] of [
    [
      "invalid argument JSON",
      "malformed JSON arguments in a structured call",
      structured("get_weather", '{"city":'),
    ],
    [
      "wrong name",
      "structured call used an undeclared or wrong tool",
      structured("erase_file"),
    ],
    [
      "wrong case",
      "structured call name has wrong case",
      structured("GET_WEATHER"),
    ],
    [
      "hallucinated city",
      "structured arguments or tool shape mismatch",
      structured("get_weather", '{"city":"Rome"}'),
    ],
    [
      "stop instead of tool_calls",
      "expected stop reason tool_calls; received stop",
      structured("get_weather", '{"city":"Oslo"}', "stop"),
    ],
    [
      "discarded response with usage",
      "empty output despite reported completion tokens",
      '{"choices":[{"message":{"content":""},"finish_reason":"stop"}],"usage":{"completion_tokens":40}}',
    ],
  ] as const) {
    it(`reports ${label}`, () =>
      assert.equal(
        inspect("chat", required, decode("chat", false, wire)).detail,
        expected,
      ));
  }

  it("detects a native JSON tool envelope returned as visible text", () => {
    const wire = JSON.stringify({
      choices: [
        {
          message: {
            content:
              '<tool_call>{"name":"get_weather","arguments":{"city":"Oslo"}}</tool_call>',
          },
          finish_reason: "stop",
        },
      ],
    });
    assert.equal(
      inspect("chat", required, decode("chat", false, wire)).detail,
      "expected call found in content instead of structured tool calls",
    );
  });

  it("detects XML split across reasoning_content deltas", () => {
    const frames = [...reasoning].map((part) => ({
      choices: [{ delta: { reasoning_content: part } }],
    }));
    const observation = decode(
      "chat",
      true,
      asSse(...frames, { choices: [{ finish_reason: "stop" }] }) +
        "data: [DONE]\r\n\r\n",
    );
    assert.equal(
      inspect("chat", required, observation).detail,
      "expected call found in reasoning instead of structured tool calls",
    );
  });

  it("recognizes tool calls in inline thinking blocks", () => {
    const wire = JSON.stringify({
      choices: [
        {
          message: { content: `<thinking>${reasoning}</thinking>` },
          finish_reason: "stop",
        },
      ],
    });
    assert.equal(
      inspect("chat", required, decode("chat", false, wire)).detail,
      "expected call found in reasoning instead of structured tool calls",
    );
  });

  it("distinguishes a finished stream from a disconnected stream", () => {
    const wire = asSse({ choices: [{ finish_reason: "tool_calls" }] });
    assert.equal(
      inspect("chat", required, decode("chat", true, wire)).detail,
      "stream ended without its terminal event",
    );
  });

  it("parses a CRLF SSE event with multiple data lines", () => {
    assert.deepEqual(
      [
        ...events(
          ': ping\r\nevent: message\r\ndata: {"a":\r\ndata: 1}\r\n\r\n',
        ),
      ],
      [{ a: 1 }],
    );
  });

  it("joins arbitrarily split Chat argument deltas without corrupting escaped or Unicode text", () => {
    fc.assert(
      fc.property(
        fc.string({ unit: "grapheme", maxLength: 75 }),
        fc.nat(),
        (value, splitAt) => {
          const args = JSON.stringify({ city: value });
          const index = splitAt % args.length;
          const frame = (arguments_: string, name?: string) => ({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, function: { name, arguments: arguments_ } },
                  ],
                },
              },
            ],
          });
          const wire =
            asSse(
              frame(args.slice(0, index), "get_weather"),
              frame(args.slice(index)),
              { choices: [{ finish_reason: "tool_calls" }] },
            ) + "data: [DONE]\r\n\r\n";
          const [call] = decode("chat", true, wire).calls;
          assert.deepEqual(call, { name: "get_weather", args });
        },
      ),
      { seed: 6037, numRuns: 100 },
    );
  });

  it("keeps parallel Chat call indices separate", () => {
    const chunk = (index: number, fn: object) => ({
      choices: [{ delta: { tool_calls: [{ index, function: fn }] } }],
    });
    const wire =
      asSse(
        chunk(1, { name: "get_time", arguments: '{"city":"L' }),
        chunk(0, { name: "get_weather", arguments: '{"city":"Oslo"}' }),
        chunk(1, { arguments: 'ima"}' }),
        { choices: [{ finish_reason: "tool_calls" }] },
      ) + "data: [DONE]\n\n";
    assert.equal(
      inspect("chat", probesFor("chat")[1]!, decode("chat", true, wire))
        .verdict,
      "pass",
    );
  });

  it("uses the final Responses snapshot once", () => {
    const item = {
      type: "function_call",
      name: "get_weather",
      arguments: '{"city":"Oslo"}',
    };
    const wire = asSse(
      { type: "response.output_item.done", item, output_index: 0 },
      {
        type: "response.completed",
        response: { status: "completed", output: [item] },
      },
    );
    assert.equal(
      inspect("responses", first, decode("responses", true, wire)).verdict,
      "pass",
    );
  });

  it("preserves a Responses namespace and reports a dropped namespace", () => {
    const item = {
      type: "function_call",
      name: "get_weather",
      arguments: '{"city":"Oslo"}',
    };
    const wire = (call: object) =>
      JSON.stringify({ status: "completed", output: [call] });
    assert.equal(
      inspect(
        "responses",
        codex[0]!,
        decode(
          "responses",
          false,
          wire({
            ...item,
            namespace: "mcp__weather",
          }),
        ),
      ).verdict,
      "pass",
    );
    assert.equal(
      inspect("responses", codex[0]!, decode("responses", false, wire(item)))
        .detail,
      "structured arguments or tool shape mismatch",
    );
  });

  it("assembles freeform custom tool input without JSON parsing", () => {
    const wire = asSse(
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "custom_tool_call", name: "record_note", input: "" },
      },
      {
        type: "response.custom_tool_call_input.delta",
        output_index: 0,
        delta: "sky is",
      },
      {
        type: "response.custom_tool_call_input.delta",
        output_index: 0,
        delta: " blue",
      },
      { type: "response.completed", response: { status: "completed" } },
    );
    assert.equal(
      inspect("responses", codex[1]!, decode("responses", true, wire)).verdict,
      "pass",
    );
  });

  it("decodes Anthropic streaming partial JSON and terminal stop_reason", () => {
    const wire = asSse(
      {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", name: "get_weather", input: {} },
      },
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"city":' },
      },
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '"Oslo"}' },
      },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use" } },
      { type: "message_stop" },
    );
    assert.equal(
      inspect("messages", required, decode("messages", true, wire)).verdict,
      "pass",
    );
  });

  it("sends matching tool-call IDs in all synthetic follow-up conversations", () => {
    for (const protocol of ["chat", "responses", "messages"] as const) {
      const probe = probesFor(protocol).find((item) => item.followup)!;
      const body = JSON.stringify(
        requestBody(protocol, "fixture", probe, { stream: false }),
      );
      assert.equal(
        body.split(protocol === "messages" ? "toolu_fixture" : "call_fixture")
          .length,
        3,
      );
      assert.match(body, /violet-618/);
    }
  });
});
