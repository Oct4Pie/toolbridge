import { CallScanner } from "./callScanner.js";

import type { ExtractedToolCall, ToolSchemas } from "../types/index.js";

export interface Detected {
  /** Text to pass on, from before the first call. */
  text: string;
  calls: ExtractedToolCall[];
  /** How many calls came before these. */
  firstIndex: number;
}

/**
 * How a result starts. Results come from the client, so after a call the model
 * made this one up, and what follows is based on it.
 */
const TOOL_RESULT = "<tool_result";

/** Finds the tool calls in a reply that arrives in pieces, in order. */
export class CallDetector {
  private readonly scanner: CallScanner;
  private count = 0;
  private afterCall = "";
  /** The model made up the result of a call. The rest isn't read. */
  stopped = false;

  /** How many calls to read. The rest of the reply is left out. */
  maxCalls = Infinity;

  constructor(
    private readonly toolNames: string[],
    schemas?: ToolSchemas,
  ) {
    this.scanner = new CallScanner(toolNames, schemas);
  }

  /** Whether the reply has a call. Text after it isn't passed on. */
  get hasCalls(): boolean {
    return this.count > 0;
  }

  /** Whether some text waits, since it may be the start of a call. */
  get isHolding(): boolean {
    return this.scanner.isHolding;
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
    const text = this.scanner.release();
    return this.hasCalls ? "" : text;
  }

  private read(text: string, final: boolean): Detected {
    const found: Detected = { text: "", calls: [], firstIndex: this.count };
    if (this.toolNames.length === 0) {
      return { ...found, text };
    }
    this.scanner.add(text);
    while (!this.stopped) {
      const next = this.scanner.next(final);
      found.text += this.pass(next.text);
      if (this.stopped || next.calls.length === 0) {
        break;
      }
      const wanted = next.calls.slice(0, this.maxCalls - this.count);
      found.calls.push(...wanted);
      this.count += wanted.length;
      this.stopped = wanted.length < next.calls.length;
      this.afterCall = "";
    }
    if (this.stopped) {
      this.scanner.release();
    }
    return found;
  }

  private pass(text: string): string {
    if (!this.hasCalls) {
      return text;
    }
    this.afterCall += text;
    this.stopped = this.afterCall.toLowerCase().includes(TOOL_RESULT);
    this.afterCall = this.afterCall.slice(1 - TOOL_RESULT.length);
    return "";
  }
}

/** The tool calls in a whole reply, and the text before the first one. */
export function findToolCalls(
  reply: string,
  toolNames: string[],
  schemas?: ToolSchemas,
): { text: string; calls: ExtractedToolCall[] } {
  const detector = new CallDetector(toolNames, schemas);
  const [start, end] = [detector.add(reply), detector.finish()];
  return {
    text: start.text + end.text,
    calls: [...start.calls, ...end.calls],
  };
}
