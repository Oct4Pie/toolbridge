import assert from "assert";

import { describe, it } from "mocha";

import { startOf } from "../../utils/toolCalls.js";

const knownToolNames: string[] = [
  "search",
  "run_code",
  "analyze",
  "replace_string_in_file",
  "insert_edit_into_file",
  "get_errors",
];

function checkToolDetection(content: string, expected: string): void {
  assert.equal(startOf(content, knownToolNames), expected);
}

describe("Tool Detection Basic Tests", () => {
  it("not detect tool calls in plain text", () => {
    const plainText = "This is plain text with no XML tags whatsoever.";
    checkToolDetection(plainText, "text");
  });

  it("not detect tool calls in HTML content", () => {
    const htmlContent = `<!DOCTYPE html>
<html>
<head>
  <title>Test Page</title>
</head>
<body>
  <header>
    <h1>Welcome to the Test</h1>
  </header>
  <main>
    <p>This is a paragraph with some <strong>bold</strong> text.</p>
  </main>
  <footer>&copy; 2025</footer>
</body>
</html>`;
    checkToolDetection(htmlContent, "text");
  });

  it("not detect tool calls in markdown with HTML", () => {
    const markdownWithHtml = `# My Document

This is a paragraph with some **bold** text and <span style="color:red;">colored</span> text.

<div class="container">
  Content inside a div
</div>

Here's some more markdown.`;
    checkToolDetection(markdownWithHtml, "text");
  });

  it("detect a valid complete tool call", () => {
    const validToolCall = `<analyze>
  I need to think about this problem carefully:
  1. First, understand the requirements
  2. Then, evaluate possible solutions
  3. Finally, implement the best approach
</analyze>`;
    checkToolDetection(validToolCall, "call analyze");
  });

  it("detect an incomplete tool call", () => {
    const incompleteToolCall = `<analyze>
  This is an incomplete tool call without a closing tag`;
    checkToolDetection(incompleteToolCall, "maybe a call");
  });

  it("detect a self-closing tool call", () => {
    const selfClosingToolCall = `<get_errors />`;
    checkToolDetection(selfClosingToolCall, "call get_errors");
  });

  it("detect a tool call within text", () => {
    const toolInText = `Here's what I'm thinking: <analyze>we should consider all the options</analyze> before deciding.`;
    checkToolDetection(toolInText, "call analyze");
  });

  it("detect multiple tool calls in text", () => {
    const multipleToolCalls = `<analyze>First thought</analyze>
And then
<run_code>console.log("hello")</run_code>`;
    checkToolDetection(multipleToolCalls, "call analyze");
  });

  it("detect tool calls in code blocks", () => {
    const toolInCodeBlock = "```xml\n<search>query here</search>\n```";
    checkToolDetection(toolInCodeBlock, "call search");
  });

  it("detect tool calls with attributes", () => {
    const toolWithAttributes = `<run_code language="javascript" timeout="5000">
  console.log("Hello world");
</run_code>`;
    checkToolDetection(toolWithAttributes, "call run_code");
  });

  it("detect tool calls with XML special chars", () => {
    const toolWithSpecialChars = `<analyze>
  Should we use if (x < 5 && y > 10) for this?
  Maybe check if &amp; is working?
</analyze>`;
    checkToolDetection(toolWithSpecialChars, "call analyze");
  });

  it("not detect similar but non-tool tags", () => {
    const similarNonToolTag = `<thinker>
  This looks like a tool but isn't in our known tools list
</thinker>`;
    checkToolDetection(similarNonToolTag, "text");
  });

  it("detect tool with CDATA section", () => {
    const toolWithCDATA = `<run_code>
  <![CDATA[
    function test() {
      if (x < 10 && y > 5) {
        return true;
      }
    }
  ]]>
</run_code>`;
    checkToolDetection(toolWithCDATA, "call run_code");
  });

  it("not detect regular XML tag (not a tool)", () => {
    const regularXmlTag = `<regular_xml_tag>
  This is just regular XML that should not be treated specially.
</regular_xml_tag>`;
    checkToolDetection(regularXmlTag, "text");
  });

  it("not detect nested non-tool tags", () => {
    const nestedNonToolTags = `<div>
  <header>
    <h1>Title</h1>
  </header>
  <p>Content</p>
</div>`;
    checkToolDetection(nestedNonToolTags, "text");
  });

  it("not detect text with angle brackets as tool calls", () => {
    const textWithAngles = `Consider the inequality x < 5 and y > 10 for this problem. When x < 0, we need to handle differently.`;
    checkToolDetection(textWithAngles, "text");
  });

  it("detect a tool call with a namespace", () => {
    const xmlWithNamespace = `<ns:search xmlns:ns="http://example.org">
  Query string
</ns:search>`;
    checkToolDetection(xmlWithNamespace, "call search");
  });

  it("detect invalid XML tool call as incomplete", () => {
    const invalidXmlToolCall = `<search>
  This has no closing tag
  <nested>But has a nested tag</nested>`;
    checkToolDetection(invalidXmlToolCall, "maybe a call");
  });

  it("detect tool in long text", () => {
    const validToolCallStr = `<analyze>
  I need to think about this problem carefully:
  1. First, understand the requirements
  2. Then, evaluate possible solutions
  3. Finally, implement the best approach
</analyze>`;
    const toolInLongText = `This is a very long paragraph that contains a lot of text. 
It goes on for several sentences discussing various topics and ideas.
${validToolCallStr}
After the tool call, there's another large block of text that continues
discussing the topic and providing more information to the reader.`;
    checkToolDetection(toolInLongText, "call analyze");
  });

  it("detect incomplete XML start for streaming (>= 3 chars matching known tool)", () => {
    const incompleteXmlStart = `<search`;
    checkToolDetection(incompleteXmlStart, "maybe a call");
  });

  it("detect tool call with weird formatting", () => {
    const toolWithWeirdFormatting = `   <analyze>
       Indented strangely
    With inconsistent
 spacing
</analyze>   `;
    checkToolDetection(toolWithWeirdFormatting, "call analyze");
  });

  it("detect tool call with newline variations", () => {
    const toolWithNewlineVariations = `<analyze>\nLet's analyze\r\nthis problem\n\rwith different\r\nnewlines\r</analyze>`;
    checkToolDetection(toolWithNewlineVariations, "call analyze");
  });

  it("detect tool with Unicode quotes", () => {
    const toolWithUnicodeQuotes = `<run_code language="javascript">
  console.log("Smart quotes");
  let message = 'Single smart quotes';
</run_code>`;
    checkToolDetection(toolWithUnicodeQuotes, "call run_code");
  });

  it("detect tool calls in markdown code block with language", () => {
    const markdownCodeWithLanguage =
      "```javascript\n<analyze>This is inside a JS code block</analyze>\n```";
    checkToolDetection(markdownCodeWithLanguage, "call analyze");
  });

  it("detect tool with XML-like code inside", () => {
    const nestedXmlLikeCode = `<run_code>
  function generateXml() {
    return "<div><p>This looks like XML but is code</p></div>";
  }
</run_code>`;
    checkToolDetection(nestedXmlLikeCode, "call run_code");
  });
});
