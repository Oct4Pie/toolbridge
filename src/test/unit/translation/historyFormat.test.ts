import assert from "node:assert/strict";

import { describe, it } from "mocha";

import { findToolCalls } from "../../../parsers/callDetector.js";
import { exampleArguments } from "../../../translation/tools/describeParameters.js";
import { flattenToolHistory } from "../../../translation/utils/toolHistory.js";

const parameters = {
  type: "object" as const,
  properties: {
    todos: {
      type: "array",
      items: {
        type: "object",
        properties: {
          content: { type: "string" },
          done: { type: "boolean" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["content", "done", "tags"],
      },
    },
    options: { type: "object", additionalProperties: true },
  },
  required: ["todos"],
};

/** A call in the history, as the model gets it with `passTools: false`. */
const shown = (args: unknown): string =>
  String(
    flattenToolHistory([
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "TodoWrite", arguments: JSON.stringify(args) },
          },
        ],
      },
    ]).messages[0]?.content,
  );

describe("Earlier calls with passTools=false", () => {
  it("writes lists and objects as elements", () => {
    const todos = [
      { content: "Read a < b", done: true, tags: ["x", "y"] },
      { content: "Test", done: false, tags: [] },
    ];
    assert.equal(
      shown({ todos }),
      `<toolbridge_calls>
  <TodoWrite id="call_1">
    <todos>
      <item>
        <content><![CDATA[Read a < b]]></content>
        <done>true</done>
        <tags>
          <item>x</item>
          <item>y</item>
        </tags>
      </item>
      <item>
        <content>Test</content>
        <done>false</done>
        <tags>[]</tags>
      </item>
    </todos>
  </TodoWrite>
</toolbridge_calls>`,
    );
  });

  it("writes them as JSON for models that call tools that way", () => {
    const args = { path: "a.md", text: "</toolbridge_calls> <b>\n" };
    const { messages } = flattenToolHistory(
      [
        {
          role: "assistant",
          content: "",
          tool_calls: [args, {}].map((given, i) => ({
            id: `call_${i}`,
            type: "function" as const,
            function: { name: "edit", arguments: JSON.stringify(given) },
          })),
        },
      ],
      "json",
    );
    const text = String(messages[0]?.content);
    assert.ok(
      text.includes('\n{"name":"edit","arguments":{},"id":"call_1"}\n'),
    );
    assert.deepEqual(findToolCalls(text, ["edit"]).calls, [
      { name: "edit", arguments: args },
      { name: "edit", arguments: {} },
    ]);
  });

  it("keeps arguments that aren't JSON, and calls without any", () => {
    const withArguments = (args: string): string =>
      String(
        flattenToolHistory([
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "run", arguments: args },
              },
            ],
          },
        ]).messages[0]?.content,
      );
    const read = (args: string): unknown =>
      findToolCalls(withArguments(args), ["run"]).calls;
    assert.deepEqual(read('{"cmd": "ls'), [
      { name: "run", arguments: { input: '{"cmd": "ls' } },
    ]);
    assert.deepEqual(read(" "), [{ name: "run", arguments: {} }]);
  });

  it("writes them like the example in the prompt", () => {
    const example = exampleArguments(parameters);
    const call = shown({
      todos: [
        { content: "example_value", done: true, tags: ["example_value"] },
      ],
    });
    assert.ok(call.includes(`\n${example}\n`), `${call}\n\n${example}`);
  });

  it("can be read back as the same call", () => {
    const args = {
      todos: [
        { content: "<b>&amp;</b> ]]> </item>", done: true, tags: ["", " a\n"] },
        { content: "42", done: false, tags: ["true", "null", "[1]"] },
        { content: "", done: false, tags: [] },
      ],
      options: {},
    };
    const calls = findToolCalls(
      shown(args),
      ["TodoWrite"],
      new Map([["todowrite", parameters]]),
    ).calls;
    assert.deepEqual(calls, [{ name: "TodoWrite", arguments: args }]);
  });

  it("keeps JSON for fields that can't be the name of an element", () => {
    const text = shown({ options: { "max size": 3, $ref: "a" } });
    assert.ok(
      text.includes('<options>{"max size":3,"$ref":"a"}</options>'),
      text,
    );
  });

  it("keeps JSON for values that are nested deeply", () => {
    const nested = (levels: number): unknown[] =>
      levels === 0 ? [] : [nested(levels - 1)];
    const text = shown({ options: nested(1000) });
    assert.match(text, /^ {20}<item>\[{993}]{993}<\/item>$/m);
    assert.ok(text.length < 3000, String(text.length));
  });
});
