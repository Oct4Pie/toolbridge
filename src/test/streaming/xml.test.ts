import { expect } from "chai";
import { describe, it } from "mocha";

import { startOf } from "../utils/toolCalls.js";

describe("Streaming XML Detection Tests", function () {
  const knownToolNames: string[] = [
    "search",
    "run_code",
    "analyze",
    "replace_string_in_file",
    "insert_edit_into_file",
    "get_errors",
  ];

  /** What is known after each chunk. */
  const statesOf = (chunks: string[]): string[] =>
    chunks.map((_, index) =>
      startOf(chunks.slice(0, index + 1).join(""), knownToolNames),
    );

  it("detect tool call in streamed chunks", function () {
    const toolCallChunks: string[] = [
      "<ana",
      "lyze>\n  I need to analyze ",
      "this problem\n</ana",
      "lyze>",
    ];

    expect(statesOf(toolCallChunks).at(-1)).to.equal("call analyze");
  });

  it("not detect HTML as tool calls", function () {
    const htmlChunks: string[] = [
      "<!DOCTYPE html>\n<ht",
      "ml>\n<head>\n  <title>Test</title>\n</head>\n<bo",
      "dy>\n  <header>\n    <h1>Title</h1>\n  </header>\n</bo",
      "dy>\n</html>",
    ];

    expect(statesOf(htmlChunks).at(-1)).to.equal("text");
  });

  it("detect tool call in mixed content", function () {
    const mixedChunks: string[] = [
      "I need to analyze this:\n\n<ana",
      "lyze>\n  This code has several issues:\n  1. Performance problems\n  ",
      "2. Security vulnerabilities\n  3. Maintainability concerns\n</ana",
      "lyze>\n\nAs you can see from my analysis...",
    ];

    expect(statesOf(mixedChunks).at(-1)).to.equal("call analyze");
  });

  it("handle malformed XML in streams", function () {
    const malformedChunks: string[] = [
      "<ana",
      "lyze>\n  This is incomplete XML with < illegal characters\n  and missing ",
      "closing brackets </ana",
    ];

    expect(statesOf(malformedChunks).at(-1)).to.equal("maybe a call");
  });

  it("handle nested tags in streamed content", function () {
    const nestedChunks: string[] = [
      "<insert_edit_into_file>\n  <explan",
      "ation>Add HTML</explanation>\n  <filePath>/path.html</filePath>\n  <co",
      "de>\n    <div>\n      <h1>Title</h1>\n    </div>\n  </co",
      "de>\n</insert_edit_into_file>",
    ];

    expect(statesOf(nestedChunks).at(-1)).to.equal(
      "call insert_edit_into_file",
    );
  });

  it("handle unicode characters in streamed content", function () {
    const unicodeChunks: string[] = [
      "<ana",
      "lyze>\n  Unicode: 你好, こんにちは, Привет\n  Emojis: 😀🚀💻\n</ana",
      "lyze>",
    ];

    expect(statesOf(unicodeChunks).at(-1)).to.equal("call analyze");
  });
});
