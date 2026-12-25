import {
  hasMadeUpResult,
  possibleResultStart,
} from "../../../parsers/xml/core/CallReader.js";
import { attemptPartialToolCallExtraction } from "../../../parsers/xml/index.js";

import type {
  ExtractedToolCall,
  PartialToolCallState,
  ToolSchemas,
} from "../../../types/index.js";

export interface Detected {
  /** Text to pass on, from before the first call. */
  text: string;
  calls: ExtractedToolCall[];
  /** How many calls came before these. */
  firstIndex: number;
}

/** Finds the tool calls in a reply that arrives in pieces, in order. */
export class CallDetector {
  private held = "";
  private partial: PartialToolCallState | null = null;
  private count = 0;
  private afterCall = "";
  /** The model made up the result of a call. The rest isn't read. */
  stopped = false;

  /** How many calls to read. The rest of the reply is left out. */
  maxCalls = Infinity;

  constructor(
    private readonly toolNames: string[],
    private readonly schemas?: ToolSchemas,
  ) {}

  /** Whether the reply has a call. Text after it isn't passed on. */
  get hasCalls(): boolean {
    return this.count > 0;
  }

  /** Whether some text waits, since it may be the start of a call. */
  get isHolding(): boolean {
    return this.held !== "";
  }

  add(text: string): Detected {
    return this.read(text, false);
  }

  /** What is left once the reply has ended. */
  finish(): Detected {
    return this.read("", true);
  }

  /** The text held back, when it can't be a call after all. */
  release(): string {
    const text = this.held;
    this.held = "";
    this.partial = null;
    return this.hasCalls ? "" : text;
  }

  private read(text: string, final: boolean): Detected {
    if (this.toolNames.length === 0) {
      return { text, calls: [], firstIndex: 0 };
    }
    const found: Detected = { text: "", calls: [], firstIndex: this.count };
    this.held += text;
    let added = text;
    while (this.held && !this.stopped) {
      const result = attemptPartialToolCallExtraction(
        this.held,
        this.toolNames,
        this.partial,
        { final, schemas: this.schemas, added },
      );
      const calls = result.complete ? (result.toolCalls ?? []) : [];
      if (calls.length === 0) {
        this.partial = result.partialState ?? null;
        if (final || !this.partial?.mightBeToolCall) {
          const end = result.heldFrom ?? this.held.length;
          found.text += this.pass(this.held.slice(0, end));
          this.held = this.held.slice(end);
        }
        break;
      }
      const start = result.startIndex ?? 0;
      found.text += this.pass(this.held.slice(0, start));
      if (this.stopped) {
        break;
      }
      const wanted = calls.slice(0, this.maxCalls - this.count);
      found.calls.push(...wanted);
      this.count += wanted.length;
      if (wanted.length < calls.length) {
        this.stopped = true;
        break;
      }
      this.afterCall = "";
      this.held = this.held.slice(start + (result.content ?? "").length);
      this.partial = result.partialState ?? null;
      added = this.held;
    }
    if (this.stopped) {
      this.held = "";
    }
    return found;
  }

  private pass(text: string): string {
    if (!this.hasCalls) {
      return text;
    }
    this.afterCall += text;
    this.stopped = hasMadeUpResult(this.afterCall);
    this.afterCall = possibleResultStart(this.afterCall);
    return "";
  }
}
