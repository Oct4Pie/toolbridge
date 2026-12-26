import { messageItem, newId, refusalPart, textPart } from "./response.js";

import type { UnknownRecord } from "../../../translation/utils/typeGuards.js";

type Emit = (type: string, payload: UnknownRecord) => void;

/** A streamed message with the model's text, or with its refusal. */
export class TextItem {
  private readonly id = newId("msg");
  private readonly ref: UnknownRecord;
  private received = "";

  constructor(
    private readonly emit: Emit,
    readonly index: number,
    readonly refusal: boolean,
  ) {
    this.ref = { item_id: this.id, output_index: index, content_index: 0 };
    emit("response.output_item.added", {
      output_index: index,
      item: messageItem(this.id, [], "in_progress"),
    });
    emit("response.content_part.added", { ...this.ref, part: this.part() });
  }

  add(text: string): void {
    this.received += text;
    if (this.refusal) {
      this.emit("response.refusal.delta", { ...this.ref, delta: text });
    } else {
      this.emit("response.output_text.delta", {
        ...this.ref,
        delta: text,
        logprobs: [],
      });
    }
  }

  /** Ends the message and returns it. */
  close(status: string): UnknownRecord {
    const text = this.received;
    if (this.refusal) {
      this.emit("response.refusal.done", { ...this.ref, refusal: text });
    } else {
      this.emit("response.output_text.done", {
        ...this.ref,
        text,
        logprobs: [],
      });
    }
    const part = this.part();
    this.emit("response.content_part.done", { ...this.ref, part });
    return messageItem(this.id, [part], status);
  }

  private part(): UnknownRecord {
    return this.refusal ? refusalPart(this.received) : textPart(this.received);
  }
}
