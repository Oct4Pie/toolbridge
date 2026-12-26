import assert from "node:assert/strict";

import { describe, it } from "mocha";

import { startOf } from "../utils/toolCalls.js";

const TOOLS = ["insert_edit_into_file", "search", "run_in_terminal"];
const CALL =
  "<insert_edit_into_file><explanation>Test</explanation><filePath>/test.js</filePath><code>console.log('test');</code></insert_edit_into_file>";

describe("HTML Buffer Overflow Regression Tests", () => {
  it("not buffer indefinitely when encountering HTML closing tags", () => {
    for (const text of [
      "</style>",
      "</style> This is some regular content that follows an HTML tag.",
      `</style> ${"x".repeat(5000)}`,
    ]) {
      assert.equal(startOf(text, TOOLS), "text");
    }
  });

  it("still detect tool calls after HTML content", () => {
    for (const text of [
      "<div>Some HTML content</div><style>body { color: red; }</style>",
      `</style>${"x".repeat(5000)}`,
    ]) {
      const name = startOf(text + CALL, TOOLS);
      assert.equal(name, "call insert_edit_into_file");
    }
  });
});
