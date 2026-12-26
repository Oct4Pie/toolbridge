import { expect } from "chai";
import { describe, it } from "mocha";

import { startOf } from "../../utils/toolCalls.js";

describe("TagDetection Tests", function () {
  const knownToolNames: string[] = [
    "search",
    "run_code",
    "analyze",
    "insert_edit_into_file",
  ];

  it("not detect HTML content as a tool call", function () {
    const htmlContent = `<header>
  <h1>Page Title</h1>
</header>
<section>
  <p>Some content here.</p>
</section>`;

    expect(startOf(htmlContent, knownToolNames)).to.equal("text");
  });

  it("detect valid tool call content", function () {
    const toolCallContent = `<analyze>
  I need to consider several factors here:
  1. Performance implications
  2. Security concerns
</analyze>`;

    expect(startOf(toolCallContent, knownToolNames)).to.equal("call analyze");
  });

  it("detect a tool call in an element that is not a tool", function () {
    const similarContent = `<header>
  <analyze>This is a tool call</analyze>
</header>`;

    expect(startOf(similarContent, knownToolNames)).to.equal("call analyze");
  });

  it("detect tool calls with HTML-like content inside them", function () {
    const mixedContent = `<insert_edit_into_file>
  <explanation>Update the HTML</explanation>
  <filePath>/path/to/file.html</filePath>
  <code>
    <div class="container">
      <h1>Updated Title</h1>
    </div>
  </code>
</insert_edit_into_file>`;

    expect(startOf(mixedContent, knownToolNames)).to.equal(
      "call insert_edit_into_file",
    );
  });
});
