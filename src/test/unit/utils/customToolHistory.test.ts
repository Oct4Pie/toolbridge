import { expect } from "chai";
import { describe, it } from "mocha";

import { normalizeCustomTools } from "../../../utils/customTools.js";

const history = [
  { role: "user", content: "fix it" },
  {
    role: "assistant",
    content: null,
    tool_calls: [
      { id: "c1", type: "custom", custom: { name: "patch", input: "+a" } },
    ],
  },
  { role: "tool", tool_call_id: "c1", content: "done" },
];
const shimmedCall = {
  id: "c1",
  type: "function",
  function: { name: "patch", arguments: '{"input":"+a"}' },
};
const customTool = { type: "custom", custom: { name: "patch" } };
const functionTool = { type: "function", function: { name: "read" } };

describe("custom tool calls in the history", () => {
  const firstCall = (tools: unknown, native: boolean): unknown => {
    const body = { messages: structuredClone(history), tools };
    normalizeCustomTools(body, native);
    return body.messages[1]?.tool_calls?.[0];
  };

  for (const [name, tools] of [
    ["no tools", undefined],
    ["only a function tool", [functionTool]],
    ["the custom tool", [customTool]],
  ] as const) {
    it(`become function calls if the request has ${name}`, () => {
      expect(firstCall(tools, false)).to.deep.equal(shimmedCall);
    });

    it(`stay as they are for a backend that knows them, with ${name}`, () => {
      expect(firstCall(tools, true)).to.deep.equal(history[1]?.tool_calls?.[0]);
    });
  }
});
