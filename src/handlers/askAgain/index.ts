import { Readable } from "node:stream";

import {
  isRecord,
  type UnknownRecord,
} from "../../translation/utils/typeGuards.js";
import { CallFinder } from "../../utils/http/callFinder.js";
import { CallDetector } from "../stream/components/callDetector.js";

import {
  DONE,
  finishOf,
  formatLike,
  hasNativeCalls,
  parseLine,
  textOf,
  textPiece,
  withText,
} from "./replyParts.js";
import { SecondTry, type SecondTryOptions } from "./secondTry.js";

async function tryWhole(
  reply: UnknownRecord,
  secondTry: SecondTry,
): Promise<UnknownRecord> {
  const text = textOf(reply);
  if (hasNativeCalls(reply) || secondTry.hasCall(text)) {
    return reply;
  }
  const finder = new CallFinder(secondTry.options.toolNames);
  finder.add(text);
  const finish = finishOf(reply);
  const newText = await secondTry.newText({ text, finish, finder });
  return newText ? withText(reply, newText) : reply;
}

/** Enough of the text so far for a start that is split between two pieces. */
const TAIL = 200;
/** A tag or a JSON object that has just been opened. */
const JUST_OPENED = /(?:<[^<>\s]*|\{\s*(?:"[^{}]*)?)$/;

/** Watches the lines of a stream until its first call, or until it ends. */
class StreamWatch {
  private readonly detector: CallDetector;
  private readonly finder: CallFinder;
  /** Lines since a call may have started. They wait until that is clear. */
  private held: Array<{ line: string; text: string }> = [];
  private text = "";
  private last: UnknownRecord = {};
  /** How much of the text was passed on. */
  private sent = 0;
  private hasCall = false;
  private isOver = false;

  constructor(private readonly secondTry: SecondTry) {
    const { toolNames, schemas } = secondTry.options;
    this.detector = new CallDetector(toolNames, schemas);
    this.finder = new CallFinder(toolNames);
  }

  /** Takes the next line, and gives what to pass on now. */
  async next(line: string): Promise<string> {
    if (this.isOver) {
      return `${line}\n`;
    }
    const finish = this.read(line);
    if (this.hasCall) {
      this.isOver = true;
    } else if (finish) {
      this.isOver = true;
      return (await this.withNewCall(line, finish)) ?? this.release();
    }
    const isWaiting =
      this.finder.found !== undefined ||
      this.detector.isHolding ||
      JUST_OPENED.test(this.text.slice(-TAIL));
    return this.isOver || !isWaiting ? this.release() : "";
  }

  /** Reads a line, and gives the finish reason if it has one. */
  private read(line: string): unknown {
    const data = parseLine(line);
    if (data === undefined || data === DONE) {
      this.held.push({ line, text: "" });
      return data;
    }
    const text = textOf(data);
    this.held.push({ line, text });
    this.last = data;
    this.text += text;
    this.finder.add(text);
    this.detector.add(text);
    this.hasCall = this.detector.hasCalls || hasNativeCalls(data);
    return finishOf(data);
  }

  /** What is left when the stream ends. */
  release(): string {
    const lines = this.held.map(({ line }) => `${line}\n`).join("");
    this.sent += this.held.reduce((sum, { text }) => sum + text.length, 0);
    this.held = [];
    return lines;
  }

  /** The held lines with a new call in them, before the last one. */
  private async withNewCall(
    line: string,
    finish: unknown,
  ): Promise<string | undefined> {
    const { detector, finder, sent, text } = this;
    const isUnclosed = detector.isHolding;
    if (detector.finish().calls.length > 0) {
      return undefined;
    }
    const reply = { text, finish, finder, isUnclosed, sent };
    const newText = await this.secondTry.newText(reply);
    if (!newText) {
      return undefined;
    }
    this.held = this.held.filter((entry) => !entry.text && entry.line !== line);
    return [
      this.release(),
      formatLike(line, textPiece(this.last, newText)),
      finish === DONE ? `${line}\n` : formatLike(line, withText(this.last, "")),
    ].join("");
  }
}

async function* linesOf(source: Readable): AsyncGenerator<string> {
  let rest = "";
  for await (const chunk of source.setEncoding("utf8")) {
    const lines = (rest + String(chunk)).split("\n");
    rest = lines.pop() ?? "";
    yield* lines;
  }
  if (rest) {
    yield rest;
  }
}

async function* tryStream(
  source: Readable,
  secondTry: SecondTry,
): AsyncGenerator<string> {
  const watch = new StreamWatch(secondTry);
  try {
    for await (const line of linesOf(source)) {
      const ready = await watch.next(line);
      if (ready) {
        yield ready;
      }
    }
  } catch (error) {
    // The client still gets what the backend sent before it failed.
    yield watch.release();
    throw error;
  }
  yield watch.release();
}

/**
 * Gives a backend's reply, whole or streamed, a second try at its tool call.
 * The new call is put into the reply as if the model had written it there.
 */
export async function withSecondTry(
  reply: unknown,
  options: SecondTryOptions,
): Promise<unknown> {
  const { request, toolNames } = options;
  if (toolNames.length === 0 || Number(request["n"] ?? 1) > 1) {
    return reply;
  }
  const secondTry = new SecondTry(options);
  if (reply instanceof Readable) {
    const stream = Readable.from(tryStream(reply, secondTry));
    // The backend has to stop when the client leaves.
    stream.once("close", () => reply.destroy());
    return stream;
  }
  return isRecord(reply) ? tryWhole(reply, secondTry) : reply;
}
