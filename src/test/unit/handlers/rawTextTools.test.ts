import assert from "node:assert/strict";

import { toChatTools } from "../../../handlers/adapters/responses/tools.js";
import {
  attemptPartialToolCallExtraction,
  extractToolCallsUnified,
  toolSchemasOf,
} from "../../../parsers/xml/index.js";

import type {
  ExtractedToolCall,
  PartialToolCallState,
  ToolSchemas,
} from "../../../types/index.js";

const NAME = "apply_patch";
const schemas = toolSchemasOf(
  toChatTools(
    [{ type: "custom", name: NAME, description: "Edit files" }],
    new Map(),
  ),
);

/** The reply in small pieces, as a stream processor feeds the parser. */
function streamed(reply: string, types: ToolSchemas): ExtractedToolCall[] {
  let buffer = "";
  let state: PartialToolCallState | null = null;
  const pieces = reply.match(/[\s\S]{1,7}/g) ?? [];
  for (const [index, piece] of pieces.entries()) {
    buffer += piece;
    const result = attemptPartialToolCallExtraction(buffer, [NAME], state, {
      final: index === pieces.length - 1,
      schemas: types,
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
}

function read(inner: string, types = schemas): unknown {
  const reply = `Here you go.\n<${NAME}>${inner}</${NAME}>`;
  const whole = extractToolCallsUnified(reply, [NAME], types);
  assert.deepEqual(streamed(reply, types), whole);
  assert.equal(whole.length, 1);
  return whole[0]?.arguments;
}

const patch = [
  "*** Begin Patch",
  "*** Update File: page.ts",
  "@@",
  "-const a = 1 < 2;",
  '+const a = "<b>bold</b>";',
  "*** End Patch",
].join("\n");
const form =
  "*** Begin Patch\n+<form>\n+  <input>old</input>\n+</form>\n*** End Patch";

describe("Calls to tools that take raw text", () => {
  for (const [label, inner, input] of [
    ["a patch", patch, patch],
    ["a patch on its own lines", `\n${patch}\n`, patch],
    ["a patch in CDATA", `<![CDATA[${patch}]]>`, patch],
    ["a patch in <input>", `<input>${patch}</input>`, patch],
    ["a patch with an <input> of its own", form, form],
    ["both", `<input>${form}</input>`, form],
    ["plain text", "sky is blue", "sky is blue"],
    ["escaped text", "a &lt; b", "a < b"],
    ["blank lines around the text", "\n\nsky\n\n", "\nsky\n"],
    ["JSON with an input", '{"input":"sky"}', "sky"],
    ["other JSON", '{ "a": 1 }', '{ "a": 1 }'],
    ["no text", "", ""],
  ] as const) {
    it(`reads ${label}`, () => {
      assert.deepEqual(read(inner), { input });
    });
  }

  it("still reads the elements of every other tool", () => {
    for (const properties of [
      { command: { type: "string" } },
      { input: { type: "string" }, path: { type: "string" } },
    ]) {
      const parameters = { type: "object", properties, required: ["input"] };
      const other = toolSchemasOf([
        { type: "function", function: { name: NAME, parameters } },
      ]);
      assert.deepEqual(read("<path>a</path>", other), { path: "a" });
      assert.deepEqual(read("sky is blue", other), {});
    }
  });
});
