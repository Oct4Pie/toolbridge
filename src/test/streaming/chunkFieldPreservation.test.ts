/**
 * Tool detection may rewrite a chunk's text, but every other field of the
 * backend chunk (native tool_calls, finish_reason) must still reach the
 * client exactly once.
 */
import { EventEmitter } from "events";

import { expect } from "chai";
import { describe, it } from "mocha";

import { OpenAISSEStreamProcessor } from "../../handlers/stream/processors/OpenAISSEStreamProcessor.js";

import type { Response } from "express";

type Event = Record<string, unknown>;
type Choice = { delta?: Event; finish_reason?: string | null };

class MockResponse extends EventEmitter {
  private readonly chunks: string[] = [];
  public headersSent = false;
  public writableEnded = false;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }

  end(): void {
    this.writableEnded = true;
    this.emit("end");
  }

  setHeader(_name: string, _value: string): void {}

  /** Each SSE payload the client received, without [DONE]. */
  events(): Event[] {
    return this.chunks
      .filter((chunk) => chunk.startsWith("data: "))
      .map((chunk) => chunk.slice(6).trim())
      .filter((data) => data && data !== "[DONE]")
      .map((data) => JSON.parse(data) as Event);
  }

  private choices(): Choice[] {
    return this.events().flatMap(
      (event) => (event["choices"] as Choice[] | undefined) ?? [],
    );
  }

  toolCalls(): Event[] {
    return this.choices().flatMap(
      (choice) => (choice.delta?.["tool_calls"] as Event[] | undefined) ?? [],
    );
  }

  finishReasons(): string[] {
    return this.choices()
      .map((choice) => choice.finish_reason)
      .filter((reason): reason is string => typeof reason === "string");
  }

  content(): string {
    return this.choices()
      .map((choice) => choice.delta?.["content"])
      .filter((text): text is string => typeof text === "string")
      .join("");
  }

  /** What the client saw, in order: "text", "tool_call" or "finish:<reason>". */
  sequence(): string[] {
    return this.choices().flatMap((choice) => {
      const out: string[] = [];
      if (typeof choice.delta?.["content"] === "string") {
        out.push("text");
      }
      if (Array.isArray(choice.delta?.["tool_calls"])) {
        out.push("tool_call");
      }
      if (choice.finish_reason) {
        out.push(`finish:${choice.finish_reason}`);
      }
      return out;
    });
  }
}

const DONE = "data: [DONE]\n\n";

const sse = (delta: Event, finishReason: string | null = null): string =>
  `data: ${JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 1,
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;

const nativeToolCall = (id: string, name: string, args: string): Event => ({
  tool_calls: [
    { index: 0, id, type: "function", function: { name, arguments: args } },
  ],
});

function processorWithTools(names: string[]): {
  res: MockResponse;
  processor: OpenAISSEStreamProcessor;
} {
  const res = new MockResponse();
  const processor = new OpenAISSEStreamProcessor(res as unknown as Response);
  processor.setTools(
    names.map((name) => ({
      type: "function" as const,
      function: { name, parameters: { type: "object", properties: {} } },
    })),
  );
  return { res, processor };
}

describe("OpenAISSEStreamProcessor - chunk field preservation", function () {
  it("forwards a native tool call that shares a chunk with text", function () {
    const { res, processor } = processorWithTools(["edit"]);

    processor.processChunk(
      sse({
        content: "Now the index cache:\n",
        ...nativeToolCall("call_1", "edit", '{"path":"a.py"}'),
      }),
    );
    processor.processChunk(DONE);

    const calls = res.toolCalls();
    expect(calls).to.have.lengthOf(1);
    expect(calls[0]?.["id"]).to.equal("call_1");
    expect((calls[0]?.["function"] as Event)["name"]).to.equal("edit");
    expect(res.sequence()).to.deep.equal(["text", "tool_call"]);
  });

  it("forwards a native tool call and finish_reason that share a chunk with text", function () {
    const { res, processor } = processorWithTools(["edit"]);

    processor.processChunk(
      sse(
        {
          content: "Editing now.",
          ...nativeToolCall("call_1", "edit", "{}"),
        },
        "tool_calls",
      ),
    );
    processor.processChunk(DONE);

    expect(res.sequence()).to.deep.equal([
      "text",
      "tool_call",
      "finish:tool_calls",
    ]);
  });

  it("keeps finish_reason while a possible tool call is being buffered", function () {
    const { res, processor } = processorWithTools(["search"]);

    // "<search>" opens a tag and never closes, so detection holds the text.
    processor.processChunk(sse({ content: "<search>" }, "stop"));
    processor.processChunk(DONE);

    expect(res.content()).to.equal("<search>");
    expect(res.sequence()).to.deep.equal(["text", "finish:stop"]);
  });

  it("keeps the backend's finish_reason when the text is a complete XML tool call", function () {
    const { res, processor } = processorWithTools(["search"]);

    processor.processChunk(
      sse({ content: "<search><query>x</query></search>" }, "tool_calls"),
    );
    processor.processChunk(DONE);

    expect(res.toolCalls()).to.have.lengthOf(1);
    expect(res.finishReasons()).to.deep.equal(["tool_calls"]);
  });

  it("forwards a chunk that carries tool_calls and finish_reason together", function () {
    const { res, processor } = processorWithTools(["edit"]);

    processor.processChunk(
      sse(nativeToolCall("call_2", "edit", "{}"), "tool_calls"),
    );
    processor.processChunk(DONE);

    expect(res.toolCalls()[0]?.["id"]).to.equal("call_2");
    expect(res.finishReasons()).to.deep.equal(["tool_calls"]);
  });

  it("forwards a native tool call that arrives while text is buffered", function () {
    const { res, processor } = processorWithTools(["search"]);

    processor.processChunk(sse({ content: "<sea" }));
    processor.processChunk(
      sse(nativeToolCall("call_3", "search", '{"query":"x"}'), "tool_calls"),
    );
    processor.processChunk(DONE);

    const calls = res.toolCalls();
    expect(calls).to.have.lengthOf(1);
    expect(calls[0]?.["id"]).to.equal("call_3");
  });

  it("sends one finish_reason for a text-only stream", function () {
    const { res, processor } = processorWithTools(["edit"]);

    processor.processChunk(sse({ content: "Nothing to do here." }, "stop"));
    processor.processChunk(DONE);

    expect(res.content()).to.equal("Nothing to do here.");
    expect(res.finishReasons()).to.deep.equal(["stop"]);
  });
});
