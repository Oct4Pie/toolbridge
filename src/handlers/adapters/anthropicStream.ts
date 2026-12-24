import {
  isRecord,
  type UnknownRecord,
} from "../../translation/utils/typeGuards.js";

import {
  anthropicError,
  estimatedTokens,
  newId,
  outputLength,
  stopReason,
  toolUseId,
  usageFrom,
} from "./anthropicResponse.js";
import { replyText } from "./replyText.js";

function argumentText(args: unknown): string {
  if (typeof args === "string") {
    return args;
  }
  return args ? JSON.stringify(args) : "";
}

interface OpenBlock {
  index: number;
  kind: "text" | "tool";
  key?: unknown;
}

export interface StreamSink {
  /** Called once before the first event, to set status and headers. */
  open(): void;
  send(text: string): void;
}

/** Turns Chat Completions stream chunks into Anthropic Messages events. */
export class MessageStream {
  private outputLength = 0;
  started = false;
  ended = false;
  private block: OpenBlock | undefined;
  private nextIndex = 0;
  private sawTools = false;
  private finish: unknown = null;
  private usage: unknown;
  private toolCount = 0;

  constructor(
    private readonly sink: StreamSink,
    private readonly model: string,
    private readonly inputEstimate: number,
  ) {}

  chunk(chunk: UnknownRecord): void {
    if (chunk["error"] !== undefined) {
      this.fail(500, chunk);
      return;
    }
    this.start();
    if (isRecord(chunk["usage"])) {
      this.usage = chunk["usage"];
    }
    const choices = Array.isArray(chunk["choices"]) ? chunk["choices"] : [];
    const choice = choices
      .filter(isRecord)
      .find((c) => (c["index"] ?? 0) === 0);
    if (!choice) {
      return;
    }
    const delta = isRecord(choice["delta"]) ? choice["delta"] : {};
    this.outputLength += outputLength(delta);
    const { text, refusal } = replyText(delta);
    [text, refusal].filter(Boolean).forEach((piece) => this.text(piece));
    if (Array.isArray(delta["tool_calls"])) {
      delta["tool_calls"].filter(isRecord).forEach((call) => this.tool(call));
    }
    if (choice["finish_reason"]) {
      this.finish = choice["finish_reason"];
    }
  }

  ping(): void {
    if (!this.ended) {
      this.start();
      this.event("ping", { type: "ping" });
    }
  }

  end(): void {
    if (this.ended) {
      return;
    }
    if (!this.finish) {
      // No finish_reason means the backend stream was cut; let the client retry.
      this.fail(500, {
        error: { message: "Backend stream ended unexpectedly" },
      });
      return;
    }
    this.start();
    this.close();
    const usage = usageFrom(this.usage, this.inputEstimate);
    this.event("message_delta", {
      type: "message_delta",
      delta: {
        stop_reason: stopReason(this.finish, this.sawTools),
        stop_sequence: null,
      },
      usage: {
        input_tokens: usage.input_tokens,
        output_tokens:
          usage.output_tokens || estimatedTokens(this.outputLength),
      },
    });
    this.event("message_stop", { type: "message_stop" });
    this.ended = true;
  }

  fail(status: number, body: unknown): void {
    if (this.ended) {
      return;
    }
    this.start();
    const { error } = anthropicError(status, body);
    this.event("error", { type: "error", error });
    this.ended = true;
  }

  private start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.sink.open();
    this.event("message_start", {
      type: "message_start",
      message: {
        id: newId("msg"),
        type: "message",
        role: "assistant",
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          ...usageFrom(undefined, this.inputEstimate),
          output_tokens: 1,
        },
      },
    });
    this.event("ping", { type: "ping" });
  }

  private text(text: string): void {
    if (this.block?.kind !== "text") {
      this.open("text", { type: "text", text: "" });
    }
    this.delta({ type: "text_delta", text });
  }

  private tool(call: UnknownRecord): void {
    const fn = isRecord(call["function"]) ? call["function"] : {};
    const key = call["index"] ?? call["id"] ?? `call-${this.toolCount}`;
    if (this.block?.kind !== "tool" || this.block.key !== key) {
      this.toolCount += 1;
      this.sawTools = true;
      this.open(
        "tool",
        {
          type: "tool_use",
          id: toolUseId(call["id"]),
          name: String(fn["name"] ?? ""),
          input: {},
        },
        key,
      );
    }
    const partial = argumentText(fn["arguments"]);
    if (partial !== "") {
      this.delta({ type: "input_json_delta", partial_json: partial });
    }
  }

  private open(
    kind: OpenBlock["kind"],
    block: UnknownRecord,
    key?: unknown,
  ): void {
    this.close();
    this.block = { index: this.nextIndex, kind, key };
    this.nextIndex += 1;
    this.event("content_block_start", {
      type: "content_block_start",
      index: this.block.index,
      content_block: block,
    });
  }

  private delta(delta: UnknownRecord): void {
    this.event("content_block_delta", {
      type: "content_block_delta",
      index: this.block?.index ?? 0,
      delta,
    });
  }

  private close(): void {
    if (this.block) {
      this.event("content_block_stop", {
        type: "content_block_stop",
        index: this.block.index,
      });
      this.block = undefined;
    }
  }

  private event(name: string, data: UnknownRecord): void {
    this.sink.send(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  }
}
