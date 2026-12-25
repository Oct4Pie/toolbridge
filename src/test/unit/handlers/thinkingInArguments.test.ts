import assert from "node:assert/strict";

import {
  attemptPartialToolCallExtraction,
  extractToolCallsUnified,
  toolSchemasOf,
} from "../../../parsers/xml/index.js";

import type {
  ExtractedToolCall,
  PartialToolCallState,
} from "../../../types/index.js";

const string = { type: "string" };
const TOOLS = ["write", "reflect"];
const SCHEMAS = toolSchemasOf([
  {
    function: {
      name: "write",
      parameters: { properties: { path: string, content: string } },
    },
  },
  {
    function: {
      name: "reflect",
      parameters: { properties: { think: string } },
    },
  },
]);

const streamed =
  (size: number) =>
  (reply: string): ExtractedToolCall[] => {
    let buffer = "";
    let state: PartialToolCallState | null = null;
    for (let at = 0; at < reply.length; at += size) {
      const added = reply.slice(at, at + size);
      buffer += added;
      const result = attemptPartialToolCallExtraction(buffer, TOOLS, state, {
        final: at + size >= reply.length,
        schemas: SCHEMAS,
        added,
      });
      if (result.complete) {
        return result.toolCalls ?? [];
      }
      state = result.partialState ?? null;
      if (!state?.mightBeToolCall) {
        buffer = "";
      }
    }
    return [];
  };

const READERS: Array<[string, (reply: string) => ExtractedToolCall[]]> = [
  ["whole", (reply) => extractToolCallsUnified(reply, TOOLS, SCHEMAS)],
  ["streamed by the character", streamed(1)],
  ["streamed in small pieces", streamed(5)],
  ["streamed in large pieces", streamed(60)],
  ["streamed at once", streamed(10_000)],
];

const wrap = (xml: string): string =>
  `<toolbridge_calls>\n${xml}\n</toolbridge_calls>`;
const write = (content: string): string =>
  `<write><path>a.md</path><content>${content}</content></write>`;

const CONTENTS: Array<[string, string]> = [
  ["a think block", "Use <think>your plan</think> first."],
  ["a thinking block", "<thinking>\nplan\n</thinking>\nThe answer."],
  ["an opening tag", "const re = /<think>/;"],
  ["a closing tag", "text.split('</think>')[1]"],
  ["two opening tags", "<think> or <thinking>"],
  ["other forms", "[thinking] a [/thinking] and ◁think▷ b ◁/think▷"],
];

describe("Thinking tags split over chunks", () => {
  it("still hide a call in the thinking", () => {
    for (const [open, close] of [
      ["<think>", "</think>"],
      ["<thinking>", "</thinking>"],
      ["[thinking]", "[/thinking]"],
      ["◁think▷", "◁/think▷"],
    ]) {
      for (const before of ["", "Hi. ", "<b>Hi.</b>", "<p>Hi.</p>"]) {
        const reply = `${before}${open}Maybe ${write("draft")}${close}\n${write("final")}`;
        for (let size = 1; size <= 30; size++) {
          assert.deepEqual(
            streamed(size)(reply).map((call) => call.arguments),
            [{ path: "a.md", content: "final" }],
            `${size}: ${reply}`,
          );
        }
      }
    }
  });
});

describe("A reply with thousands of thinking blocks", function () {
  this.timeout(60_000);

  for (const [name, thought] of [
    ["that start a call", "<write><path>b"],
    ["that name a tool", "Use <write> here."],
    ["with a whole call", write("draft")],
  ] as const) {
    it(`is read quickly, with blocks ${name}`, () => {
      const reply = `<think>${thought}</think>\n`.repeat(5000) + write("final");
      const start = performance.now();
      const calls = extractToolCallsUnified(reply, TOOLS, SCHEMAS);
      const time = performance.now() - start;
      assert.deepEqual(
        calls.map((call) => call.arguments),
        [{ path: "a.md", content: "final" }],
      );
      assert.ok(time < 1500, `took ${Math.round(time)} ms`);
    });
  }
});

describe("Thinking tags in a tool's arguments are text", () => {
  for (const [reader, read] of READERS) {
    describe(reader, () => {
      for (const [name, content] of CONTENTS) {
        it(`keeps ${name}`, () => {
          const expected = [
            { name: "write", arguments: { path: "a.md", content } },
          ];
          for (const reply of [
            wrap(write(content)),
            write(content),
            `<think>Which file? <write> it.</think>\n${wrap(write(content))}`,
            `Sure.\n${wrap(`<think>Now.</think>${write(content)}`)}`,
          ]) {
            assert.deepEqual(read(reply), expected, reply);
          }
        });
      }

      it("ignores a call in the thinking", () => {
        const draft = wrap(write("draft"));
        const expected = [
          { name: "write", arguments: { path: "a.md", content: "final" } },
        ];
        for (const reply of [
          `<think>Maybe ${draft}</think>${wrap(write("final"))}`,
          `<think>Maybe <write><path>b</think>${wrap(write("final"))}`,
          wrap(`<think>Maybe ${write("draft")}</think>${write("final")}`),
          `<think>a</think><think>${draft}</think>${write("final")}`,
        ]) {
          assert.deepEqual(read(reply), expected, reply);
        }
        assert.deepEqual(read(`<think>Maybe ${draft}`), []);
      });

      it("drops thinking between the arguments, unless it is one", () => {
        assert.deepEqual(
          read(wrap("<write><think>Hm.</think><path>a</path></write>")),
          [{ name: "write", arguments: { path: "a" } }],
        );
        assert.deepEqual(read(wrap("<reflect><think>Hm.</think></reflect>")), [
          { name: "reflect", arguments: { think: "Hm." } },
        ]);
      });
    });
  }
});
