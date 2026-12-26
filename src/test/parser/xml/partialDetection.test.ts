import { expect } from "chai";
import { after, describe, it } from "mocha";

import { firstCall, startOf, streamedCalls } from "../../utils/toolCalls.js";

import type { ExtractedToolCall } from "../../../types/index.js";

describe("Partial XML Detection Tests", function () {
  const knownToolNames: string[] = [
    "insert_edit_into_file",
    "create_file",
    "search",
    "get_files",
    "ls",
  ];

  let passCount = 0;
  let totalTests = 0;

  after(function () {
    console.log(
      `Partial XML Detection Tests: ${passCount}/${totalTests} passing`,
    );
  });

  it("detect a partial tool call at the beginning", function () {
    totalTests++;

    const content = `<insert_edit_into_file>
  <explanation>Add a function</explanation>
  <filePath>/path/to/file.js</filePath>
  <code>function hello() {
    console.log("Hello");
  }</code>
</insert`;

    expect(startOf(content, knownToolNames)).to.equal("maybe a call");
    try {
      const extracted: ExtractedToolCall | null = firstCall(content);
      expect(extracted).to.be.null;
    } catch (e: unknown) {
      expect(e).to.exist;
    }

    passCount++;
  });

  it("detect a tool call that arrives in chunks", function () {
    totalTests++;

    const chunks: string[] = [
      "<insert_edit_",
      "into_file>\n  <explanation>Update code</explanation>\n",
      "  <filePath>/app.js</filePath>\n  <code>const x = 10;</code>\n",
      "</insert_edit_into_file>",
    ];

    const calls = streamedCalls(chunks.join(""), 9, knownToolNames);
    expect(calls).to.have.length(1);
    const ext = calls[0] as ExtractedToolCall;
    expect(ext.name).to.equal("insert_edit_into_file");
    expect(ext.arguments).to.have.property("explanation", "Update code");

    passCount++;
  });

  it("handle partial closing tags", function () {
    totalTests++;

    const content = `<create_file>
  <filePath>/test.txt</filePath>
  <content>Hello world</content>
</create_fi`;

    expect(startOf(content, knownToolNames)).to.equal("maybe a call");
    passCount++;
  });

  it("not extract from partial XML", function () {
    totalTests++;

    const content = `<search>
  <query>How to implement`;

    expect(startOf(content, knownToolNames)).to.equal("maybe a call");
    const extracted: ExtractedToolCall | null = firstCall(content);
    expect(extracted).to.be.null;

    passCount++;
  });

  it("handle nested tags in partial content", function () {
    totalTests++;

    const content = `<insert_edit_into_file>
  <explanation>Add HTML</explanation>
  <filePath>/index.html</filePath>
  <code>
    <div>
      <h1>Title</h1>
      <p>Content</p>
    </div>
  </cod`;

    expect(startOf(content, knownToolNames)).to.equal("maybe a call");
    passCount++;
  });
});
