import { expect } from "chai";
import { describe, it } from "mocha";

import { CallDetector } from "../../../parsers/callDetector.js";
import { startOf } from "../../utils/toolCalls.js";

describe("Streaming Chunked Tool Call Tests", function () {
  const knownToolNames: string[] = [
    "search",
    "run_code",
    "analyze",
    "replace_string_in_file",
    "insert_edit_into_file",
    "get_errors",
    "create_file",
  ];

  /** The tools that are called in a reply with these chunks. */
  const calledTools = (chunks: string[]): string[] => {
    const detector = new CallDetector(knownToolNames);
    const calls = chunks.flatMap((chunk) => detector.add(chunk).calls);
    return [...calls, ...detector.finish().calls].map(({ name }) => name);
  };

  const simpleChunkedTool: string[] = [
    "Let me analyze this problem: <ana",
    "lyze>We need to consider the following factors:\n",
    "1. Performance implications\n2. Security concerns\n",
    "3. User experience</ana",
    "lyze>\n\nBased on these considerations...",
  ];

  const htmlInChunkedTool: string[] = [
    "I'll create a component for you: ",
    "\n<create_file>\n  <filePath>/src/Button.jsx</filePath>\n  <content>",
    "import React from 'react';\n\nfunction Button(props) {\n  return (",
    "\n    <button\n      className={`btn ${props.primary ? 'btn-primary' : ''}`}\n",
    "      onClick={props.onClick}\n    >\n      {props.children}\n",
    '      {props.icon && <span className="icon">{props.icon}</span>}\n    </button>',
    "\n  );\n}\n\nexport default Button;</content>\n</create_file>",
  ];

  const delayedToolInChunks: string[] = [
    "<div>\n  <h1>Understanding the Problem</h1>\n  <p>This is a complex issue that requires careful analysis.</p>\n</div>",
    "\n\nLet's break this down step by step.\n\nFirst, ",
    "I need to analyze the core issues: <analyze>\n",
    "  Based on the code, there are several problems:\n",
    "  - The authentication flow is inconsistent\n",
    "  - Error handling is insufficient\n",
    "  - The API doesn't properly validate inputs\n</analyze>",
  ];

  const codeWithBreakingChars: string[] = [
    "Let's fix that validation function: \n<run_code>\n",
    "  <language>javascript</language>\n  <code>\nfunction validateInput(data) {",
    "\n  if (!data || typeof data !== 'object') {\n    return { valid: false, error: 'Invalid data' };\n  }",
    "\n\n  // Check required fields\n  if (!data.value || data.value === '') {",
    "\n    return { valid: false, error: 'Value is required' };\n  }",
    "\n\n  // Validate range\n  const val = Number(data.value);\n  if (isNaN(val) || val < 0 || val > 100) {",
    "\n    return { valid: false, error: `Value must be a number between 0-100, got: ${data.value}` };",
    "\n  }\n\n  return { valid: true, data: { ...data, value: val } };",
    "\n}\n  </code>\n</run_code>",
  ];

  const multiplePartialTools: string[] = [
    "Let me analyze this problem carefully. ",
    "Here's my analysis: <analyze>",
    "The key issue seems to be with the data validation logic. ",
    "It doesn't properly handle edge cases like empty arrays or null values.",
    "</analyze>\n\nNow I can implement a solution based on this analysis.",
  ];

  it("detect simple tool call in chunks", function () {
    const completeContent = simpleChunkedTool.join("");
    expect(startOf(completeContent, knownToolNames)).to.equal("call analyze");
  });

  it("detect tool call with HTML/JSX in chunks", function () {
    const completeContent = htmlInChunkedTool.join("");
    expect(startOf(completeContent, knownToolNames)).to.equal(
      "call create_file",
    );
  });

  it("detect tool call after HTML-like content", function () {
    const [htmlContent = ""] = delayedToolInChunks;
    expect(startOf(htmlContent, knownToolNames)).to.equal("text");
    expect(calledTools(delayedToolInChunks)).to.deep.equal(["analyze"]);
  });

  it("detect tool call with code containing XML-breaking characters", function () {
    expect(calledTools(codeWithBreakingChars)).to.deep.equal(["run_code"]);
  });

  it("handle multiple potential but invalid tool calls and find the valid one", function () {
    expect(calledTools(multiplePartialTools)).to.deep.equal(["analyze"]);
  });
});
