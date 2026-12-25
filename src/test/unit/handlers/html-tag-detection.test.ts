import assert from "assert";

import { describe, it } from "mocha";

import { startOf } from "../../utils/toolCalls.js";

describe("HTML Tag Detection Tests", () => {
  const knownTools: string[] = [
    "insert_edit_into_file",
    "search",
    "run_in_terminal",
  ];

  describe("Common HTML Tag Detection", () => {
    it("immediately reject common HTML opening tags", () => {
      const htmlTags: string[] = [
        "div",
        "span",
        "p",
        "h1",
        "h2",
        "style",
        "script",
        "body",
        "html",
        "head",
      ];

      htmlTags.forEach((tag: string) => {
        const content: string = `<${tag}>Some content`;
        assert.equal(startOf(content, knownTools), "text");
      });
    });

    it("immediately reject common HTML closing tags", () => {
      const htmlTags: string[] = ["div", "span", "p", "h1", "style", "script"];

      htmlTags.forEach((tag: string) => {
        const content: string = `</${tag}>`;
        assert.equal(startOf(content, knownTools), "text");
      });
    });

    it("reject HTML tags with attributes", () => {
      const content: string = '<div class="container" id="main">Content</div>';
      assert.equal(startOf(content, knownTools), "text");
    });

    it("reject self-closing HTML tags", () => {
      const tags: string[] = ["img", "br", "hr", "input", "meta"];

      tags.forEach((tag: string) => {
        const content: string = `<${tag} />`;
        assert.equal(startOf(content, knownTools), "text");
      });
    });
  });

  describe("HTML vs Tool Call Differentiation", () => {
    it("differentiate HTML from tool calls", () => {
      const htmlContent: string = "<div>This is HTML content</div>";
      assert.equal(startOf(htmlContent, knownTools), "text");
      const toolContent: string =
        "<insert_edit_into_file><explanation>Test</explanation></insert_edit_into_file>";
      assert.equal(
        startOf(toolContent, knownTools),
        "call insert_edit_into_file",
      );
    });

    it("not reject valid tool calls that happen to start with HTML tag names", () => {
      const customTools: string[] = [
        ...knownTools,
        "div_creator",
        "style_formatter",
      ];

      const content1: string =
        "<div_creator><param>value</param></div_creator>";
      const content2: string =
        "<style_formatter><param>value</param></style_formatter>";

      assert.equal(startOf(content1, customTools), "call div_creator");
      assert.equal(startOf(content2, customTools), "call style_formatter");
    });
  });
});
