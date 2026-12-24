import assert from "node:assert/strict";

import { CallDetector } from "../../../handlers/stream/components/callDetector.js";
import {
  extractToolCallsUnified,
  toolSchemasOf,
} from "../../../parsers/xml/index.js";

import type { ExtractedToolCall } from "../../../types/index.js";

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

const streamed =
  (size: number) =>
  (reply: string, names: string[]): ExtractedToolCall[] => {
    const detector = new CallDetector(names, schemasFor(names));
    const calls: ExtractedToolCall[] = [];
    for (let at = 0; at < reply.length; at += size) {
      calls.push(...detector.add(reply.slice(at, at + size)).calls);
    }
    return [...calls, ...detector.finish().calls];
  };

const ways = [
  [
    "not streamed",
    (reply: string, names: string[]) =>
      extractToolCallsUnified(reply, names, schemasFor(names)),
  ],
  ["streamed", streamed(3)],
  ["streamed in one piece", streamed(10_000)],
] as const;

const call = (tag: string, q = "7"): string => `<${tag}><q>${q}</q></${tag}>`;

describe("Tool names with a colon", () => {
  it("still reads a tag with a namespace before the tool's name", () => {
    assert.deepEqual(extractToolCallsUnified(call("tool:search"), ["search"]), [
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
