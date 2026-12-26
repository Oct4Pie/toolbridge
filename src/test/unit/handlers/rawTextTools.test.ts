import assert from "node:assert/strict";

import { toChatTools } from "../../../handlers/adapters/responses/tools.js";
import { findToolCalls } from "../../../parsers/callDetector.js";
import { toolSchemasOf } from "../../../parsers/xml/index.js";
import { streamedCalls } from "../../utils/toolCalls.js";

const NAME = "apply_patch";
const schemas = toolSchemasOf(
  toChatTools(
    [{ type: "custom", name: NAME, description: "Edit files" }],
    new Map(),
  ),
);

function read(inner: string, types = schemas): unknown {
  const reply = `Here you go.\n<${NAME}>${inner}</${NAME}>`;
  const whole = findToolCalls(reply, [NAME], types).calls;
  assert.deepEqual(streamedCalls(reply, 7, [NAME], types), whole);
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
