import { expect } from "chai";
import { describe, it } from "mocha";

import { startOf } from "../../utils/toolCalls.js";

describe("Tool Call Handler", function () {
  describe("The start of a reply", function () {
    const knownToolNames: string[] = [
      "search",
      "run_code",
      "analyze",
      "get_weather",
      "calculate",
    ];

    it("detect a simple complete tool call", function () {
      const content: string = "<search><query>test query</query></search>";
      expect(startOf(content, knownToolNames)).to.equal("call search");
    });

    it("detect a tool call with whitespace and newlines", function () {
      const content: string = `
        <search>
          <query>test query with spaces</query>
        </search>
      `;
      expect(startOf(content, knownToolNames)).to.equal("call search");
    });

    it("not detect unknown tool names", function () {
      const content: string =
        "<unknown_tool><param>value</param></unknown_tool>";
      expect(startOf(content, knownToolNames)).to.equal("text");
    });

    it("detect tool call in code block", function () {
      const content: string =
        "```xml\n<search><query>in code block</query></search>\n```";
      expect(startOf(content, knownToolNames)).to.equal("call search");
    });

    it("detect a partial tool call with opening tag only", function () {
      const content: string = "<search><query>incomplete";
      expect(startOf(content, knownToolNames)).to.equal("maybe a call");
    });

    it("detect self-closing tags as complete", function () {
      const content: string = '<search param="value"/>';
      expect(startOf(content, knownToolNames)).to.equal("call search");
    });

    it("handle empty content", function () {
      const content: string = "";
      expect(startOf(content, knownToolNames)).to.equal("text");
    });

    it("handle non-XML content", function () {
      const content: string = "This is just plain text without XML";
      expect(startOf(content, knownToolNames)).to.equal("text");
    });

    it("handle text with angle brackets but no valid XML", function () {
      const content: string = "This has < and > symbols but not valid XML";
      expect(startOf(content, knownToolNames)).to.equal("text");
    });

    it("detect tool call with leading text", function () {
      const content: string =
        "Here's a tool call: <search><query>find this</query></search>";
      expect(startOf(content, knownToolNames)).to.equal("call search");
    });

    it("detect tool call with trailing text", function () {
      const content: string =
        "<search><query>find this</query></search> And here are the results:";
      expect(startOf(content, knownToolNames)).to.equal("call search");
    });

    it("find a tool in another letter case", function () {
      const content: string =
        "<SEARCH><query>uppercase tool name</query></SEARCH>";
      expect(startOf(content, knownToolNames)).to.equal("call search");
    });

    it("read a tag with a namespace", function () {
      const content: string =
        '<ns:search xmlns:ns="http://example.com"><query>with namespace</query></ns:search>';
      expect(startOf(content, knownToolNames)).to.equal("call search");
    });

    it("not detect any tools when knownToolNames is empty", function () {
      const content: string = "<search><query>test query</query></search>";
      expect(startOf(content, [])).to.equal("text");
    });
  });
});
