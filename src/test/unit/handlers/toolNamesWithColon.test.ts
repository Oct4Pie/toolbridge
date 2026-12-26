import assert from "node:assert/strict";

import { findToolCalls } from "../../../parsers/callDetector.js";
import { toolSchemasOf } from "../../../parsers/xml/index.js";
import { streamedCalls } from "../../utils/toolCalls.js";

const schemasFor = (names: string[]) =>
  toolSchemasOf(
    names.map((name) => ({
      type: "function",
      function: {
        name,
        parameters: { type: "object", properties: { q: { type: "string" } } },
      },
    })),
  );

const streamed = (size: number) => (reply: string, names: string[]) =>
  streamedCalls(reply, size, names, schemasFor(names));

const ways = [
  [
    "not streamed",
    (reply: string, names: string[]) =>
      findToolCalls(reply, names, schemasFor(names)).calls,
  ],
  ["streamed", streamed(3)],
  ["streamed in one piece", streamed(10_000)],
] as const;

const call = (tag: string, q = "7"): string => `<${tag}><q>${q}</q></${tag}>`;

describe("Tool names with a colon", () => {
  it("still reads a tag with a namespace before the tool's name", () => {
    assert.deepEqual(findToolCalls(call("tool:search"), ["search"]).calls, [
      { name: "search", arguments: { q: 7 } },
    ]);
  });

  for (const [label, read] of ways) {
    describe(label, () => {
      for (const [title, reply, names, expected] of [
        ["a call", call("mcp:search"), ["mcp:search"], ["mcp:search"]],
        [
          "a call in the wrapper",
          `<toolbridge_calls>\n${call("mcp:search")}\n</toolbridge_calls>`,
          ["mcp:search"],
          ["mcp:search"],
        ],
        [
          "text and two calls",
          `Both. ${call("mcp:search")}\n${call("db:search")}`,
          ["mcp:search", "db:search"],
          ["mcp:search", "db:search"],
        ],
        [
          "a tool with and one without the prefix",
          call("mcp:search") + call("search"),
          ["search", "mcp:search"],
          ["mcp:search", "search"],
        ],
        ["two colons", call("mcp:web:get"), ["mcp:web:get"], ["mcp:web:get"]],
        ["capitals", call("MCP:Search"), ["MCP:Search"], ["MCP:Search"]],
      ] as Array<[string, string, string[], string[]]>) {
        it(`reads ${title}`, () => {
          const calls = read(reply, names);
          assert.deepEqual(
            calls,
            expected.map((name) => ({ name, arguments: { q: "7" } })),
          );
        });
      }

      it("reads a call that is cut off", () => {
        const wrapped = `<toolbridge_calls>${call("mcp:search")}`;
        assert.deepEqual(read(wrapped, ["mcp:search"]), [
          { name: "mcp:search", arguments: { q: "7" } },
        ]);
      });
    });
  }
});
