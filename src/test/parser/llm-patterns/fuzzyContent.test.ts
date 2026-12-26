import { expect } from "chai";
import { describe, it } from "mocha";

import { firstCall, startOf } from "../../utils/toolCalls.js";

import type { ExtractedToolCall } from "../../../types/index.js";

describe("Fuzzy LLM Content Tests", function () {
  const knownToolNames: string[] = ["search", "analyze", "run_code"];

  it("extract tool calls from mixed markdown and code content", function () {
    const complexInput = `<analyze>This user prefers dark theme and has notifications enabled.</analyze>`;

    expect(startOf(complexInput, knownToolNames)).to.equal("call analyze");
    const extracted: ExtractedToolCall | null = firstCall(
      complexInput,
      knownToolNames,
    );
    expect(extracted).to.not.be.null;
    expect(extracted).to.not.be.null;
    const ex = extracted as ExtractedToolCall;
    expect(ex.name).to.equal("analyze");
    expect(ex.arguments).to.be.a("object");
  });

  it("handle minimalist tool calls", function () {
    const minimalistToolCall = `<analyze>Simple analysis.</analyze>`;

    const result: ExtractedToolCall | null = firstCall(
      minimalistToolCall,
      knownToolNames,
    );
    expect(result).to.not.be.null;
    expect((result as ExtractedToolCall).name).to.equal("analyze");
    expect((result as ExtractedToolCall).arguments).to.be.a("object");
  });

  it("document behavior with tool calls followed by text", function () {
    const toolCallWithTrailingText = `<analyze>Analysis.</analyze>\nFollowed by more text`;

    expect(startOf(toolCallWithTrailingText, knownToolNames)).to.equal(
      "call analyze",
    );
    const result: ExtractedToolCall | null = firstCall(
      toolCallWithTrailingText,
      knownToolNames,
    );
    expect(result).to.not.be.null;
    expect((result as ExtractedToolCall).name).to.equal("analyze");
    expect((result as ExtractedToolCall).arguments).to.be.a("object");
  });

  it("extract tool calls with text before but not after", function () {
    const toolCallWithLeadingText = `Here's my analysis: <analyze>Simple analysis.</analyze>`;

    const result: ExtractedToolCall | null = firstCall(
      toolCallWithLeadingText,
      knownToolNames,
    );
    expect(result).to.not.be.null;
    expect((result as ExtractedToolCall).name).to.equal("analyze");
    expect((result as ExtractedToolCall).arguments).to.be.a("object");
  });
});
