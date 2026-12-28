import assert from "node:assert/strict";

import { describe, it } from "mocha";

import { normalizeCustomTools } from "../../../utils/customTools.js";

describe("A custom tool that has to be called", () => {
  const request = (): Record<string, any> => ({
    tools: [{ type: "custom", custom: { name: "patch" } }],
    tool_choice: { type: "custom", custom: { name: "patch" } },
  });

  it("is required as a function, like the tool itself", () => {
    const body = request();
    assert.deepEqual([...normalizeCustomTools(body, false)], ["patch"]);
    assert.equal(body["tools"][0].function.name, "patch");
    assert.deepEqual(body["tool_choice"], {
      type: "function",
      function: { name: "patch" },
    });
  });

  it("stays as it is for a backend that has custom tools", () => {
    const body = request();
    assert.equal(normalizeCustomTools(body, true).size, 0);
    assert.deepEqual(body, request());
  });
});
