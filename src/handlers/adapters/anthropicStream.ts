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

interface Block {
  kind: "text" | "thinking" | "tool";
  start: UnknownRecord;
  callId?: unknown;
  /** The text or the arguments received so far. */
  received: string;
}

/** Whether nothing more can come for a block, so the next one can start. */
function isComplete({ kind, received }: Block): boolean {
  if (kind !== "tool") {
    return true;
  }
  if (!received.trimEnd().endsWith("}")) {
    return false;
  }
  try {
    JSON.parse(received);
    return true;
  } catch {
    return false;
  }
}

function deltaOf(kind: Block["kind"], piece: string): UnknownRecord {
  switch (kind) {
    case "text":
      return { type: "text_delta", text: piece };
    case "thinking":
      return { type: "thinking_delta", thinking: piece };
    case "tool":
      return { type: "input_json_delta", partial_json: piece };
  }
}

export interface StreamSink {
  /** Called once before the first event, to set status and headers. */
  open(): void;
  send(text: string): void;
}

/**
 * Turns Chat Completions stream chunks into Anthropic Messages events. These
 * send one block at a time, but a backend may mix the pieces of parallel calls.
 */
export class MessageStream {
  private outputLength = 0;
  started = false;
  ended = false;
  /** The first block is being sent, and the others wait until it's complete. */
  private readonly blocks: Block[] = [];
  private readonly calls = new Map<unknown, Block>();
  private index = 0;
  private finish: unknown = null;
  private usage: unknown;

  constructor(
    private readonly sink: StreamSink,
    private readonly model: string,
    private readonly inputEstimate: number,
    /** The thinking in a delta, if the client wants to see it. */
    private readonly thinkingOf: (delta: unknown) => string | undefined = () =>
      undefined,
  ) {}

  chunk(chunk: UnknownRecord): void {
    if (chunk["error"]) {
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
    this.thinking(this.thinkingOf(choice["delta"]));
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
    while (this.blocks.length > 0) {
      this.next();
    }
    const usage = usageFrom(this.usage, this.inputEstimate);
    this.event("message_delta", {
      type: "message_delta",
      delta: {
        stop_reason: stopReason(this.finish, this.calls.size > 0),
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
    const last = this.blocks.at(-1);
    this.add(
      last?.kind === "text"
        ? last
        : this.queue("text", { type: "text", text: "" }),
      text,
    );
  }

  private thinking(thinking: string | undefined): void {
    if (!thinking) {
      return;
    }
    const last = this.blocks.at(-1);
    this.add(
      last?.kind === "thinking"
        ? last
        : this.queue("thinking", {
            type: "thinking",
            thinking: "",
            signature: "",
          }),
      thinking,
    );
  }

  private tool(call: UnknownRecord): void {
    const fn = isRecord(call["function"]) ? call["function"] : {};
    const key = call["index"] ?? call["id"] ?? `call-${this.calls.size}`;
    let block = this.calls.get(key);
    // Some backends number every call 0, so a name can also start a new one.
    const reused =
      block !== undefined &&
      Boolean(fn["name"]) &&
      (call["id"] ? call["id"] !== block.callId : !this.blocks.includes(block));
    if (!block || reused) {
      block = this.queue("tool", {
        type: "tool_use",
        id: toolUseId(call["id"]),
        name: String(fn["name"] ?? ""),
        input: {},
      });
      block.callId = call["id"];
      this.calls.set(key, block);
    }
    this.add(block, argumentText(fn["arguments"]));
  }

  private queue(kind: Block["kind"], start: UnknownRecord): Block {
    const block = { kind, start, received: "" };
    this.blocks.push(block);
    if (this.blocks.length === 1) {
      this.open(block);
    }
    return block;
  }

  private add(block: Block, piece: string): void {
    block.received += piece;
    if (block === this.blocks[0]) {
      this.delta(block, piece);
    }
    while (this.blocks[1] && this.blocks[0] && isComplete(this.blocks[0])) {
      this.next();
    }
  }

  /** Ends the first block and sends what the one after it has so far. */
  private next(): void {
    if (this.blocks[0]?.kind === "thinking") {
      this.sendDelta({ type: "signature_delta", signature: "" });
    }
    this.event("content_block_stop", {
      type: "content_block_stop",
      index: this.index,
    });
    this.index += 1;
    this.blocks.shift();
    if (this.blocks[0]) {
      this.open(this.blocks[0]);
      this.delta(this.blocks[0], this.blocks[0].received);
    }
  }

  private open(block: Block): void {
    this.event("content_block_start", {
      type: "content_block_start",
      index: this.index,
      content_block: block.start,
    });
  }

  private delta({ kind }: Block, piece: string): void {
    if (piece !== "") {
      this.sendDelta(deltaOf(kind, piece));
    }
  }

  private sendDelta(delta: UnknownRecord): void {
    this.event("content_block_delta", {
      type: "content_block_delta",
      index: this.index,
      delta,
    });
  }

  private event(name: string, data: UnknownRecord): void {
    this.sink.send(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  }
}
