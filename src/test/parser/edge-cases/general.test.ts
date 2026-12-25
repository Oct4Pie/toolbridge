import { expect } from "chai";
import { describe, it } from "mocha";

import { firstCall, startOf } from "../../utils/toolCalls.js";

describe("Edge Case Tests", function () {
  const knownToolNames: string[] = [
    "search",
    "run_code",
    "analyze",
    "replace_string_in_file",
    "insert_edit_into_file",
    "get_errors",
  ];

  const emptyContent = "";

  let veryLargeToolCall = "<analyze>\n";
  for (let i = 0; i < 5000; i++) {
    veryLargeToolCall += `  Line ${i}: This is a very long tool call that tests buffer handling\n`;
  }
  veryLargeToolCall += "</analyze>";

  let deeplyNestedXml = "<analyze>\n";
  for (let i = 0; i < 50; i++) {
    deeplyNestedXml += "  ".repeat(i) + `<level${i}>\n`;
  }
  for (let i = 49; i >= 0; i--) {
    deeplyNestedXml += "  ".repeat(i) + `</level${i}>\n`;
  }
  deeplyNestedXml += "</analyze>";

  const unicodeXml = `<analyze>
    UTF-8 characters: 你好, こんにちは, Привет, مرحبا, 안녕하세요
    Special symbols: ©®™§¶†‡※
    Emojis: 😀🚀💻🔥🌈
  </analyze>`;

  const invalidSyntaxToolCall = `<analyze>
    This has <unclosed tag
    And also has < illegal characters
    Plus missing closing tag`;

  const multipleToolTags = `<analyze>First thought</analyze><run_code>print("Hello")</run_code><get_errors>file.js</get_errors>`;

  const emptyToolCall = `<analyze></analyze>`;

  const wrongCaseToolCall = `<ANALYZE>
    This tool name is uppercase but our known tools are lowercase
  </ANALYZE>`;

  const extraContentToolName = "<thinkExtra>Content</thinkExtra>";

  const emptyToolList: string[] = [];

  const xmlWithComments = `<analyze>
    <!-- This is a comment inside a tool call -->
    Here is the actual content
    <!-- Another comment -->
  </analyze>`;

  const malformedClosingTag = `<analyze>
    Content here
  </thinkk>`;

  const normalXmlInCodeBlock =
    "```xml\n<custom>This is regular XML and should NOT be detected as a tool</custom>\n```";

  const toolInXmlCodeBlock =
    "```xml\n<analyze>This is a tool in a code block and should be detected</analyze>\n```";

  const partialToolInXmlCodeBlock =
    "```xml\n<thin>This is similar to a tool but not exact match</thin>\n```";

  it("handle empty content", function () {
    expect(startOf(emptyContent, knownToolNames)).to.equal("text");
  });

  it("handle very large tool calls", function () {
    expect(startOf(veryLargeToolCall, knownToolNames)).to.equal("call analyze");
  });

  it("handle deeply nested XML", function () {
    expect(startOf(deeplyNestedXml, knownToolNames)).to.equal("call analyze");
  });

  it("handle Unicode characters in XML", function () {
    expect(startOf(unicodeXml, knownToolNames)).to.equal("call analyze");
  });

  it("handle invalid syntax in tool calls", function () {
    expect(startOf(invalidSyntaxToolCall, knownToolNames)).to.equal(
      "maybe a call",
    );
  });

  it("detect the first tool in multiple tool tags", function () {
    expect(startOf(multipleToolTags, knownToolNames)).to.equal("call analyze");
  });

  it("handle empty tool calls", function () {
    expect(startOf(emptyToolCall, knownToolNames)).to.equal("call analyze");
  });

  it("find a tool in another letter case", function () {
    expect(startOf(wrongCaseToolCall, knownToolNames)).to.equal("call analyze");
  });

  it("not detect tool names that are partially matched", function () {
    expect(startOf(extraContentToolName, knownToolNames)).to.equal("text");
  });

  it("handle empty tool list", function () {
    expect(startOf(emptyToolCall, emptyToolList)).to.equal("text");
  });

  it("handle XML with comments", function () {
    expect(startOf(xmlWithComments, knownToolNames)).to.equal("call analyze");
  });

  it("handle malformed closing tags", function () {
    expect(startOf(malformedClosingTag, knownToolNames)).to.equal(
      "maybe a call",
    );
  });

  it("handle XML in code blocks", function () {
    expect(firstCall(normalXmlInCodeBlock, knownToolNames)).to.equal(null);
    expect(startOf(toolInXmlCodeBlock, knownToolNames)).to.equal(
      "call analyze",
    );
    expect(firstCall(partialToolInXmlCodeBlock, knownToolNames)).to.equal(null);
  });
});
