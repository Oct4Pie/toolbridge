import { expect } from "chai";
import { describe, it } from "mocha";

import { streamedCalls } from "../utils/toolCalls.js";

describe("HtmlTool Tests", function () {
  it("process HTML chunks", function () {
    const chunks: string[] = [
      `Here's a simple HTML document:`,
      `\n<create_file>`,
      `\n  <filePath>/test/index.html</filePath>`,
      `\n  <content><!DOCTYPE html>`,
      `\n<html>`,
      `\n<head>`,
      `\n  <title>Test Page</title>`,
      `\n</head>`,
      `\n<body>`,
      `\n  <h1>Hello World</h1>`,
      `\n  <p>This is a test page with <em>emphasis</em> and <strong>strong</strong> text.</p>`,
      `\n</body>`,
      `\n</html>`,
      `\n  </content>`,
      `\n</create_file>`,
    ];

    const content = chunks.join("");
    for (const size of [1, 10, content.length]) {
      const calls = streamedCalls(content, size, ["test_tool", "create_file"]);
      expect(calls.map(({ name }) => name)).to.deep.equal(["create_file"]);
      expect(calls[0]?.arguments).to.have.property(
        "filePath",
        "/test/index.html",
      );
    }
  });
});
