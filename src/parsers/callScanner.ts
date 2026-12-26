import {
  isUnclear,
  knownCalls,
  replyOfCalls,
  xmlCalls,
  type Calls,
  type Mention,
  type Place,
  type Start,
} from "./callStart.js";
import { toolsOf, type Tools } from "./formats/callFormats.js";
import { REPLY_START, textAfter } from "./formats/knownCalls.js";
import { readElement } from "./xml/core/CallReader.js";
import { endOfThinking, thinkingCloserAt } from "./xml/core/thinking.js";
import { parseEndTag, toolNameIn } from "./xml/utils/xmlParsing.js";

import type { ExtractedToolCall, ToolSchemas } from "../types/index.js";

/** Where the text before something ends. */
interface Cut {
  cut: number;
}

/** The next calls in a reply, and the text before them that can be passed on. */
export interface Scanned {
  text: string;
  calls: ExtractedToolCall[];
}

/** A code block that was opened, with nothing in it so far. */
const EMPTY_BLOCK = /```[\w+#.-]*\s*$/;

/**
 * Goes through a reply once, as it arrives, and finds the calls in it. It only
 * decides what can't change anymore, whatever follows. So the calls don't
 * depend on how the reply is split into pieces.
 */
export class CallScanner {
  private readonly tools: Tools;
  /** The text that wasn't passed on yet. */
  private held = "";
  /** How much of it was looked at. */
  private pos = 0;
  /** What the reply has before that, without the thinking. */
  private seen = REPLY_START;
  /** Whether text was passed on, and up to where that can't be undone. */
  private hasText = false;
  private textStart = 0;
  /** The closing tag of the thinking, if the model is thinking. */
  private thinkingCloser: string | undefined;
  private mentions: Array<Mention & Cut> = [];
  /** Calls after a mention. If that is a call too, they are part of it. */
  private found: Array<Calls & Cut> = [];
  /** Nothing changes before one of these arrives, and the end of the text. */
  private waitFor: string[] | undefined;
  private tail = "";

  constructor(names: string[], schemas: ToolSchemas | undefined) {
    this.tools = toolsOf(names, schemas);
  }

  get isHolding(): boolean {
    return this.held !== "";
  }

  /** All the text that is held. */
  release(): string {
    const text = this.held;
    this.held = "";
    this.pos = 0;
    this.mentions = [];
    this.found = [];
    this.waitFor = undefined;
    return text;
  }

  add(text: string): void {
    this.held += text;
    if (!this.waitFor) {
      return;
    }
    const recent = this.tail + text;
    const lower = recent.toLowerCase();
    if (this.waitFor.some((tag) => lower.includes(tag.toLowerCase()))) {
      this.waitFor = undefined;
    } else {
      this.keepTail(recent);
    }
  }

  /** Call this again until there are no more calls. */
  next(final: boolean): Scanned {
    if (final || !this.waitFor) {
      this.scan(final);
    }
    const [first] = this.found;
    const [mention] = this.mentions;
    if (!first || (mention && mention.start < first.start && !final)) {
      return { text: this.pass(final), calls: [] };
    }
    this.found.shift();
    const text = this.held.slice(0, first.cut);
    this.drop(first.end);
    this.mentions = this.mentions.filter(({ start }) => start >= 0);
    return { text, calls: first.calls };
  }

  private scan(final: boolean): void {
    this.waitFor = undefined;
    while (this.pos < this.held.length) {
      if (this.thinkingCloser && !this.skipThinking()) {
        return;
      }
      const start = this.nextStart(final);
      if (typeof start === "number") {
        this.advance(start);
      } else if ("calls" in start) {
        this.keep(start);
        if (this.mentions.length === 0) {
          return;
        }
      } else {
        this.advance(start.start);
        if ("waitFor" in start) {
          this.waitFor = start.waitFor;
          this.keepTail(this.held);
          return;
        }
        this.mentions.push({ ...start, cut: this.cutAt(this.pos) });
        this.advance(start.openEnd);
      }
    }
  }

  private keep(calls: Calls): void {
    const { start } = calls;
    // A mention that is a call after all starts before what was looked at.
    const mention = this.mentions.find((item) => item.start === start);
    if (!mention) {
      this.advance(start);
    }
    const isBefore = (item: { start: number }) => item.start < start;
    const cut = mention?.cut ?? this.cutAt(start);
    this.found = [...this.found.filter(isBefore), { ...calls, cut }];
    this.mentions = this.mentions.filter(isBefore);
    this.pos = calls.end;
    this.seen = { ...REPLY_START, hasText: true };
  }

  private drop(length: number): void {
    this.held = this.held.slice(length);
    this.pos -= length;
    this.textStart = Math.max(this.textStart - length, 0);
    const moved = <T extends { cut: number; start: number }>(item: T): T => ({
      ...item,
      cut: item.cut - length,
      start: item.start - length,
    });
    this.found = this.found.map((item) => ({
      ...moved(item),
      end: item.end - length,
    }));
    this.mentions = this.mentions.map((item) => ({
      ...moved(item),
      openEnd: item.openEnd - length,
    }));
  }

  private advance(to: number): void {
    this.seen = textAfter(this.seen, this.held.slice(this.pos, to));
    this.pos = to;
  }

  private skipThinking(): boolean {
    const closer = this.thinkingCloser ?? "";
    const end = endOfThinking(this.held, closer, this.pos);
    if (end < 0) {
      let start = Math.max(this.pos, this.held.length - closer.length + 1);
      const isStart = (from: number): boolean =>
        closer.startsWith(this.held.slice(from).toLowerCase());
      while (!isStart(start)) {
        start++;
      }
      this.pos = start;
    } else {
      this.pos = end;
      this.thinkingCloser = undefined;
    }
    this.textStart = this.pos;
    return end >= 0;
  }

  private keepTail(text: string): void {
    const longest = Math.max(1, ...(this.waitFor ?? []).map((t) => t.length));
    this.tail = longest > 1 ? text.slice(1 - longest) : "";
  }

  /** What starts here, or at the next tag. */
  private nextStart(final: boolean): Start {
    const { held: text, tools } = this;
    const place = { text, start: this.pos, tools, final };
    const all = this.seen.hasText ? undefined : replyOfCalls(place);
    if (all) {
      return all;
    }
    const start = text.slice(this.pos).search(/[<[◁]/);
    if (start < 0) {
      return text.length;
    }
    this.advance(this.pos + start);
    return this.tagAt({ ...place, start: this.pos });
  }

  private tagAt(place: Place): Start {
    const { text, start, final } = place;
    const closer = thinkingCloserAt(text, start);
    if (closer) {
      this.hasText ||= this.seen.hasText;
      this.thinkingCloser = closer;
      // The tag isn't text of the reply.
      this.pos++;
      return this.pos;
    }
    if (!final && isUnclear(place)) {
      return { start, waitFor: undefined };
    }
    const isInCode = this.seen.code + this.seen.ticks !== "";
    return (
      this.closedMention(place) ??
      xmlCalls(place) ??
      (isInCode ? start + 1 : knownCalls(place))
    );
  }

  /** A mention that turns out to be a call, since its closing tag is here. */
  private closedMention(place: Place): Start | undefined {
    const { text, start, tools, final } = place;
    if (text[start + 1] !== "/" || this.mentions.length === 0) {
      return undefined;
    }
    const closing = parseEndTag(text, start);
    const name = closing && toolNameIn(closing.name, tools.byLowerName);
    const mention = this.mentions.filter(({ tool }) => tool === name).at(-1);
    if (!closing || !mention) {
      return undefined;
    }
    if (closing.isOpen && !final) {
      return { start, waitFor: undefined };
    }
    const { end } = closing;
    const element = { ...mention, closeStart: start, end };
    return { ...mention, end, calls: [readElement(text, element, tools)] };
  }

  /**
   * Where the text ends if a call starts here. A code block that was opened for
   * the call isn't part of it, and neither is empty space before the first text.
   */
  private cutAt(index: number): number {
    const { held, seen, textStart } = this;
    const isInBlock = (seen.code || seen.ticks).length >= 3;
    const block = isInBlock
      ? held.slice(textStart, index).search(EMPTY_BLOCK)
      : -1;
    const end = block < 0 ? index : textStart + block;
    const isEmpty = !this.hasText && !held.slice(textStart, end).trim();
    return isEmpty ? textStart : end;
  }

  /** Text up to where a call may start. */
  private pass(final: boolean): string {
    let end = this.held.length;
    if (!final) {
      const { seen } = this;
      const ticks = seen.code === "" ? seen.ticks.length : 0;
      const isAtEnd = this.pos === this.held.length;
      end = Math.min(
        this.mentions[0]?.cut ?? end,
        this.cutAt(this.pos),
        isAtEnd ? Math.max(this.pos - ticks, this.textStart) : this.pos,
      );
    }
    const text = this.held.slice(0, end);
    this.hasText ||= text.slice(this.textStart).trim() !== "";
    if (end > 0) {
      this.drop(end);
    }
    return text;
  }
}
