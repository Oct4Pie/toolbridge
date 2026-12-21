import {
  isRecord,
  isString,
  type UnknownRecord,
} from "../../../translation/utils/typeGuards.js";

import {
  baseResponse,
  callKey,
  messageItem,
  newId,
  reasoningItem,
  reasoningOf,
  STREAM_CUT_MESSAGE,
  streamErrorOf,
  statusFor,
  textPart,
  toolItem,
  toUsage,
  type ResponseContext,
} from "./response.js";

import type { ChatOutput } from "../chatCapture.js";

interface OpenItem {
  index: number;
  id: string;
  text: string;
}

interface OpenCall {
  index: number;
  callId: string | undefined;
  name: string;
  args: string;
  item: UnknownRecord;
}

/** Re-encodes chat completion chunks as Responses API stream events. */
export class ResponsesStream {
  private seq = 0;
  private started = false;
  private ended = false;
  private nextIndex = 0;
  private readonly output: UnknownRecord[] = [];
  private text: OpenItem | undefined;
  private reasoning: OpenItem | undefined;
  private readonly calls = new Map<string, OpenCall>();
  private finishReason: unknown;
  private usage: unknown;

  constructor(
    private readonly ctx: ResponseContext,
    private readonly out: ChatOutput,
  ) {}

  chunk(chunk: UnknownRecord): void {
    if (this.ended) {
      return;
    }
    if (chunk["error"] !== undefined) {
      const { message, code } = streamErrorOf(chunk["error"]);
      this.fail(message, code);
      return;
    }
    if (isRecord(chunk["usage"])) {
      this.usage = chunk["usage"];
    }
    const choices = Array.isArray(chunk["choices"]) ? chunk["choices"] : [];
    const choice = choices.find(
      (c) => isRecord(c) && (c["index"] ?? 0) === 0,
    ) as UnknownRecord | undefined;
    if (choice) {
      this.start();
      this.choice(choice);
    }
  }

  done(): void {
    if (this.ended) {
      return;
    }
    if (this.finishReason === undefined) {
      this.fail(STREAM_CUT_MESSAGE);
      return;
    }
    this.start();
    this.closeAll();
    const { status, incomplete_details } = statusFor(this.finishReason);
    const type =
      status === "completed" ? "response.completed" : "response.incomplete";
    this.emit(type, {
      response: {
        ...this.response(status),
        incomplete_details,
        completed_at: Math.floor(Date.now() / 1000),
        usage: toUsage(this.usage),
      },
    });
    this.ended = true;
    this.out.end();
  }

  fail(message: string, code: string | null = null): void {
    if (this.ended) {
      return;
    }
    this.start();
    this.closeAll();
    this.emit("response.failed", {
      response: {
        ...this.response("failed"),
        error: { code: code ?? "server_error", message },
        usage: toUsage(this.usage),
      },
    });
    this.ended = true;
    this.out.end();
  }

  private response(status: string): UnknownRecord {
    return { ...baseResponse(this.ctx, status), output: this.output };
  }

  private emit(type: string, payload: UnknownRecord): void {
    const event = { type, sequence_number: this.seq++, ...payload };
    this.out.send(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
  }

  private start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    const response = this.response("in_progress");
    this.emit("response.created", { response });
    this.emit("response.in_progress", { response });
  }

  private choice(choice: UnknownRecord): void {
    if (
      choice["finish_reason"] !== undefined &&
      choice["finish_reason"] !== null
    ) {
      this.finishReason = choice["finish_reason"];
    }
    const delta = isRecord(choice["delta"]) ? choice["delta"] : {};
    const reasoning = reasoningOf(delta);
    if (reasoning) {
      this.reasoningDelta(reasoning);
    }
    if (isString(delta["content"]) && delta["content"] !== "") {
      this.textDelta(delta["content"]);
    }
    const calls = Array.isArray(delta["tool_calls"]) ? delta["tool_calls"] : [];
    calls.forEach((call, position) => {
      if (isRecord(call)) {
        this.callDelta(call, position);
      }
    });
  }

  private reasoningDelta(text: string): void {
    if (this.text || this.calls.size > 0) {
      return;
    }
    if (!this.reasoning) {
      this.reasoning = { index: this.nextIndex++, id: newId("rs"), text: "" };
      this.emit("response.output_item.added", {
        output_index: this.reasoning.index,
        item: { id: this.reasoning.id, type: "reasoning", summary: [] },
      });
    }
    this.reasoning.text += text;
    this.emit("response.reasoning_text.delta", {
      item_id: this.reasoning.id,
      output_index: this.reasoning.index,
      content_index: 0,
      delta: text,
    });
  }

  private textDelta(text: string): void {
    this.closeReasoning();
    if (!this.text) {
      this.text = { index: this.nextIndex++, id: newId("msg"), text: "" };
      this.emit("response.output_item.added", {
        output_index: this.text.index,
        item: messageItem(this.text.id, [], "in_progress"),
      });
      this.emit("response.content_part.added", {
        ...this.textRef(),
        part: textPart(""),
      });
    }
    this.text.text += text;
    this.emit("response.output_text.delta", {
      ...this.textRef(),
      delta: text,
      logprobs: [],
    });
  }

  private textRef(): UnknownRecord {
    return {
      item_id: this.text?.id,
      output_index: this.text?.index,
      content_index: 0,
    };
  }

  private callDelta(call: UnknownRecord, position: number): void {
    this.closeReasoning();
    this.closeText();
    const key = callKey(call, position);
    const fn = isRecord(call["function"]) ? call["function"] : {};
    let open = this.calls.get(key);
    if (!open) {
      open = this.openCall(call, fn);
      this.calls.set(key, open);
    } else if (isString(fn["name"]) && open.name === "") {
      open.name = fn["name"];
    }
    const args = fn["arguments"];
    const piece = isString(args) ? args : args ? JSON.stringify(args) : "";
    if (piece === "") {
      return;
    }
    open.args += piece;
    if (open.item["type"] === "function_call") {
      this.emit("response.function_call_arguments.delta", {
        item_id: open.item["id"],
        output_index: open.index,
        delta: piece,
      });
    }
  }

  private openCall(call: UnknownRecord, fn: UnknownRecord): OpenCall {
    const name = isString(fn["name"]) ? fn["name"] : "";
    const callId = isString(call["id"]) ? call["id"] : undefined;
    const item = toolItem(
      this.ctx,
      { ...(callId ? { id: callId } : {}), name, arguments: "" },
      "in_progress",
    );
    const open = { index: this.nextIndex++, callId, name, args: "", item };
    this.emit("response.output_item.added", { output_index: open.index, item });
    return open;
  }

  private closeAll(): void {
    this.closeReasoning();
    this.closeText();
    for (const open of this.calls.values()) {
      this.closeCall(open);
    }
    this.calls.clear();
    this.output.sort(
      (a, b) => (a["_index"] as number) - (b["_index"] as number),
    );
    this.output.forEach((item) => delete item["_index"]);
  }

  private finishItem(index: number, item: UnknownRecord): void {
    this.emit("response.output_item.done", { output_index: index, item });
    this.output.push({ ...item, _index: index });
  }

  private closeReasoning(): void {
    const open = this.reasoning;
    if (!open) {
      return;
    }
    this.reasoning = undefined;
    this.emit("response.reasoning_text.done", {
      item_id: open.id,
      output_index: open.index,
      content_index: 0,
      text: open.text,
    });
    this.finishItem(open.index, reasoningItem(open.id, open.text));
  }

  private closeText(): void {
    if (!this.text) {
      return;
    }
    const ref = this.textRef();
    const { id, index, text } = this.text;
    this.text = undefined;
    this.emit("response.output_text.done", { ...ref, text, logprobs: [] });
    this.emit("response.content_part.done", { ...ref, part: textPart(text) });
    this.finishItem(index, messageItem(id, [textPart(text)]));
  }

  private closeCall(open: OpenCall): void {
    const final = toolItem(this.ctx, {
      ...(open.callId ? { id: open.callId } : {}),
      name: open.name,
      arguments: open.args,
    });
    final["id"] = open.item["id"];
    final["call_id"] = open.item["call_id"];
    const ref = { item_id: final["id"], output_index: open.index };
    if (final["type"] === "custom_tool_call") {
      this.emit("response.custom_tool_call_input.delta", {
        ...ref,
        delta: final["input"],
      });
      this.emit("response.custom_tool_call_input.done", {
        ...ref,
        input: final["input"],
      });
    } else {
      this.emit("response.function_call_arguments.done", {
        ...ref,
        arguments: open.args,
      });
    }
    this.finishItem(open.index, final);
  }
}
