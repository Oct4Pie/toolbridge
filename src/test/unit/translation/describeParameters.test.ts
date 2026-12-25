import assert from "node:assert/strict";

import { findToolCalls } from "../../../parsers/callDetector.js";
import { toolSchemasOf } from "../../../parsers/xml/index.js";
import { buildXMLToolInstructionsFromGeneric } from "../../../translation/tools/promptUtils.js";

import type { GenericTool } from "../../../translation/types/index.js";

const toolWith = (parameters: Record<string, unknown>): GenericTool =>
  ({
    type: "function",
    function: { name: "save", description: "Saves", parameters },
  }) as GenericTool;

const promptFor = (properties: unknown, rest: object = {}): string =>
  buildXMLToolInstructionsFromGeneric([
    toolWith({ type: "object", properties, ...rest }),
  ]);

/** The part of the prompt that describes a parameter. */
const describeParameter = (schema: unknown, rest: object = {}): string => {
  const prompt = promptFor({ value: schema }, rest);
  return /<parameter name="value"[\s\S]*?<\/parameter>/.exec(prompt)?.[0] ?? "";
};

/** The arguments of the example call, as ToolBridge reads them. */
const exampleArguments = (parameters: Record<string, unknown>): unknown => {
  const tool = toolWith({ type: "object", ...parameters });
  const prompt = buildXMLToolInstructionsFromGeneric([tool]);
  const example = /<examples>([\s\S]*)<\/examples>/.exec(prompt)?.[1] ?? "";
  return findToolCalls(example, ["save"], toolSchemasOf([tool])).calls[0]
    ?.arguments;
};

const STATUS = { type: "string", enum: ["pending", "done"] };

describe("Parameters in the prompt", () => {
  for (const [name, schema] of [
    ["allowed values", STATUS],
    ["the items of a list", { type: "array", items: { type: "integer" } }],
    [
      "the fields of an object",
      {
        type: "object",
        properties: { id: { type: "string", description: "Its <id>" } },
        required: ["id"],
      },
    ],
    ["limits", { type: "integer", minimum: 1, maximum: 5 }],
  ] as const) {
    it(`describes ${name}`, () => {
      const text = describeParameter(schema);
      assert.ok(text.includes(`<schema>${JSON.stringify(schema)}</schema>`));
    });
  }

  it("keeps a plain parameter as short as it was", () => {
    assert.equal(
      describeParameter({ type: "string", description: "The city" }),
      `<parameter name="value" type="string" required="false">
        <description>The city</description>
      </parameter>`,
    );
  });

  it("names every type a value can have", () => {
    const $defs = { place: { type: "object", properties: {} } };
    for (const [schema, label] of [
      [{ type: ["string", "null"] }, "string | null"],
      [{ anyOf: [{ type: "string" }, { type: "null" }] }, "string | null"],
      [{ $ref: "#/$defs/place" }, "object"],
      [{ enum: ["a", "b"] }, "string"],
      [{}, "any"],
    ] as const) {
      const text = describeParameter(schema, { $defs });
      assert.ok(text.includes(`type="${label}"`), text);
    }
  });

  it("includes what a $ref points to", () => {
    for (const key of ["$defs", "definitions"]) {
      const definitions = { [key]: { status: STATUS } };
      const properties = { value: { $ref: `#/${key}/status` } };
      const line = `<definitions>${JSON.stringify(definitions)}</definitions>`;
      assert.ok(promptFor(properties, definitions).includes(line));
      assert.ok(!promptFor({ value: STATUS }, definitions).includes(line));
    }
  });

  it("accepts a schema that isn't an object and a description that isn't text", () => {
    for (const schema of [null, true, { type: "string", description: 5 }]) {
      assert.ok(describeParameter(schema).includes("No description"));
    }
  });
});

describe("The example call in the prompt", () => {
  it("has values of the declared types, in the form that is read back", () => {
    const parameters = {
      $defs: { status: STATUS },
      properties: {
        text: { type: "string" },
        count: { type: "integer" },
        on: { type: "boolean" },
        labels: { type: "array", items: { type: "string" } },
        todos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              content: { type: "string" },
              note: { type: "string" },
              status: { $ref: "#/$defs/status" },
            },
            required: ["content", "status"],
          },
        },
        unused: { type: "string" },
      },
      required: ["text", "count", "on", "labels", "todos"],
    };
    assert.deepEqual(exampleArguments(parameters), {
      text: "example_value",
      count: 42,
      on: true,
      labels: ["example_value"],
      todos: [{ content: "example_value", status: "pending" }],
    });
  });

  it("ends for a schema that contains itself", () => {
    const node = {
      type: "object",
      properties: {
        name: { type: "string" },
        children: { type: "array", items: { $ref: "#/$defs/node" } },
      },
    };
    const example = exampleArguments({
      $defs: { node },
      properties: { root: { $ref: "#/$defs/node" } },
    }) as { root: { name: string } };
    assert.equal(example.root.name, "example_value");
  });
});
