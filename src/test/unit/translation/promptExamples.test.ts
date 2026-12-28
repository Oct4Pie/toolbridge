import assert from "node:assert/strict";

import { describe, it } from "mocha";

import { findToolCalls } from "../../../parsers/callDetector.js";
import { toolSchemasOf } from "../../../parsers/xml/index.js";
import {
  createToolReminderMessage,
  toolPrompt,
} from "../../../translation/tools/promptUtils.js";

import type { OpenAITool } from "../../../types/index.js";

const tool = (name: string, properties: object): OpenAITool =>
  ({
    type: "function",
    function: { name, parameters: { type: "object", properties } },
  }) as OpenAITool;

const tools = [
  tool("edit", {
    path: { type: "string" },
    lines: { type: "array", items: { type: "string" } },
    options: { type: "object", properties: { dry: { type: "boolean" } } },
  }),
  tool("get_time", {}),
  tool("get_weather", { city: { type: "string" } }),
];

/** Models copy the examples they get, so ToolBridge has to read them. */
describe("The examples that a model gets", () => {
  for (const format of ["xml", "json"] as const) {
    it(`are calls that ToolBridge reads, in ${format}`, () => {
      const names = tools.map((one) => one.function.name);
      for (const parallel of [true, false]) {
        const prompt = toolPrompt(tools, { format, parallel });
        const example = /<examples>\n([\s\S]*)\n<\/examples>/.exec(prompt)?.[1];
        const { text, calls } = findToolCalls(
          example ?? "",
          names,
          toolSchemasOf(tools),
        );
        assert.equal(text, "");
        assert.deepEqual(calls, [
          {
            name: "edit",
            arguments: {
              path: "example_value",
              lines: ["example_value"],
              options: { dry: true },
            },
          },
          ...(parallel ? [{ name: "get_time", arguments: {} }] : []),
        ]);
        assert.equal(prompt.includes("one after another"), parallel);
      }
    });

    it(`are calls that ToolBridge reads, in the reminder for ${format}`, () => {
      const reminder = createToolReminderMessage([tool("edit", {})], format);
      assert.deepEqual(findToolCalls(reminder, ["tool_name"]).calls, [
        { name: "tool_name", arguments: { param: "value" } },
      ]);
    });
  }
});
