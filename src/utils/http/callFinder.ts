import { escapeRegExp } from "../../parsers/xml/utils/escapeRegExp.js";

/** How tool calls start, in the formats that models are trained on. */
const CALL_STARTS = [
  "<(?:\\w+:)?(?:toolbridge_calls|tool_calls?|function_calls?)>",
  "<function=",
  "<invoke name=",
  "\\[TOOL_CALLS]",
  "<[|｜][^<>\\s]*(?:tool|function|python|channel|DSML)",
];

const THINKING_START = /^\s*(?:<think(?:ing)?>|◁think▷|\[thinking\])/i;
const THINKING_END = /<\/think(?:ing)?>|◁\/think▷|\[\/thinking\]/i;

/** Enough of the text so far for a start that is split between two pieces. */
const TAIL = 200;

/**
 * Finds where a tool call starts in a reply, also in a format that can't be
 * read. The model can mention calls in its thinking or in backticks. Those
 * aren't meant as calls.
 */
export class CallFinder {
  /** The start of a call, and its place in the text. */
  found: { text: string; index: number } | undefined;
  /** Where the thinking ends, and the answer starts. */
  answerIndex = 0;
  isThinking = false;

  private readonly callStart: RegExp;
  private tail = "";
  private tailIndex = 0;
  private hasThought = false;

  constructor(toolNames: string[]) {
    const names = toolNames.map(escapeRegExp).join("|");
    const json = `"name"\\s*:\\s*"(?:${names})"\\s*,\\s*"(?:arguments|parameters)"`;
    const starts = [...CALL_STARTS, json].join("|");
    this.callStart = new RegExp(`(?<!\`)(?:${starts})`, "i");
  }

  add(text: string): void {
    this.tail += text;
    if (!this.hasThought) {
      this.skipThinking();
    }
    if (!this.found && !this.isThinking) {
      const match = this.callStart.exec(this.tail);
      this.found = match
        ? { text: match[0], index: this.tailIndex + match.index }
        : undefined;
    }
    this.drop(this.tail.length - TAIL);
  }

  /** Some models leave out the tag that starts their thinking. */
  private skipThinking(): void {
    const end = THINKING_END.exec(this.tail);
    if (end) {
      this.drop(end.index + end[0].length);
      this.answerIndex = this.tailIndex;
      this.found = undefined;
      this.hasThought = true;
      this.isThinking = false;
    } else if (this.tailIndex === 0) {
      this.isThinking = THINKING_START.test(this.tail);
    }
  }

  private drop(length: number): void {
    if (length > 0) {
      this.tail = this.tail.slice(length);
      this.tailIndex += length;
    }
  }
}
