import { EventEmitter } from "events";

import { expect } from "chai";
import { describe, it } from "mocha";

import { OpenAISSEStreamProcessor } from "../../handlers/stream/processors/OpenAISSEStreamProcessor.js";

import type { OpenAITool } from "../../types/index.js";
import type { Response } from "express";

class MockResponse extends EventEmitter {
  public readonly chunks: string[] = [];
  public writableEnded = false;
  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }
  end(): void {
    this.writableEnded = true;
  }
  setHeader(): void {}
}

const tools: OpenAITool[] = [
  {
    type: "function",
    function: {
      name: "search",
      parameters: { type: "object", properties: {} },
    },
  },
];

const sse = (content: string): string =>
  `data: ${JSON.stringify({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  })}\n\n`;

describe("Streaming: think blocks", () => {
  it("does not emit a call written inside an open think block", () => {
    const res = new MockResponse();
    const processor = new OpenAISSEStreamProcessor(res as unknown as Response);
    processor.setTools(tools);
    for (const piece of [
      "<think>",
      "maybe <toolbridge_calls><search><query>x</query></search></toolbridge_calls>",
      "</think>",
      "No call needed.",
    ]) {
      processor.processChunk(sse(piece));
    }
    processor.processChunk("data: [DONE]\n\n");

    const out = res.chunks.join("");
    expect(out).to.not.include('"tool_calls"');
    expect(out).to.include("No call needed.");
  });
});
