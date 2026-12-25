import assert from "node:assert/strict";

import { findToolCalls } from "../../../parsers/callDetector.js";
import { toolSchemasOf } from "../../../parsers/xml/index.js";

type Schema = Record<string, unknown>;

/** What a call's argument is read as, when it has this schema. */
function read(raw: string, schema: Schema, $defs: Schema = {}): unknown {
  const parameters = { type: "object", properties: { value: schema }, $defs };
  const schemas = toolSchemasOf([
    { type: "function", function: { name: "set", parameters } },
  ]);
  const reply = `<set><value>${raw}</value></set>`;
  const [call] = findToolCalls(reply, ["set"], schemas).calls;
  return (call?.arguments as Schema | undefined)?.["value"];
}

describe("XML argument values", () => {
  const unit = { type: "string", enum: ["celsius", "fahrenheit"] };

  for (const [label, schema] of [
    ["enum", unit],
    ["enum without a type", { enum: ["celsius", 1] }],
    ["enum that may be null", { anyOf: [unit, { type: "null" }] }],
    [
      "union of constants",
      { anyOf: [{ const: "fahrenheit" }, { const: "celsius" }] },
    ],
    ["reference", { $ref: "#/$defs/unit" }],
  ] as Array<[string, Schema]>) {
    it(`drops the white space around a listed value: ${label}`, () => {
      for (const raw of ["celsius", "\ncelsius\n", "  celsius "]) {
        assert.equal(read(raw, schema, { unit }), "celsius");
      }
    });
  }

  it("drops it in a list of such values too", () => {
    assert.deepEqual(
      read("<item>\ncelsius\n</item><item>fahrenheit</item>", {
        type: "array",
        items: unit,
      }),
      ["celsius", "fahrenheit"],
    );
  });

  it("keeps it if the value isn't listed, or is listed that way", () => {
    assert.equal(read("\nkelvin\n", unit), "\nkelvin\n");
    assert.equal(read("\nOslo\n", { type: "string" }), "\nOslo\n");
    assert.equal(read(" a", { enum: ["a", " a"] }), " a");
  });

  it("decodes numeric entities", () => {
    const text = { type: "string" };
    for (const [raw, value] of [
      ["it&#39;s", "it's"],
      ["it&#x27;s", "it's"],
      ["it&#X2019;s", "it’s"],
      ["a&#10;b", "a\nb"],
      ["&#128512; &#x1F600;", "😀 😀"],
      ["a &lt; b &#38;&#38; c", "a < b && c"],
    ] as const) {
      assert.equal(read(raw, text), value);
      assert.equal(read(raw, {}), value);
    }
  });

  it("leaves what isn't an entity for a character as it is", () => {
    for (const raw of [
      "&amp;#39;",
      "&#0;",
      "&#xD800;",
      "&#x110000;",
      "&#99999999;",
      "&#x;",
      "&#39",
      "&#a;",
    ]) {
      const value = raw === "&amp;#39;" ? "&#39;" : raw;
      assert.equal(read(raw, { type: "string" }), value);
    }
    const page = "<p>it&#39;s</p>";
    assert.equal(read(page, { type: "string" }), page);
  });
});
