import {
  OPENINGS,
  readJsonCalls,
  readTagged,
  type Tools,
} from "./callFormats.js";
import { TextReader } from "./TextReader.js";

import type { ExtractedToolCall, TextBefore } from "../../types/index.js";

export const REPLY_START: TextBefore = { hasText: false, code: "", ticks: "" };

/** What a reply has so far, once this text is added to it. */
export const textAfter = (before: TextBefore, text: string): TextBefore => {
  const added = before.ticks + text;
  const ticks = /`*$/.exec(added)?.[0] ?? "";
  let { code } = before;
  for (const [mark] of added
    .slice(0, added.length - ticks.length)
    .matchAll(/`+|\n/g)) {
    if (mark === "\n") {
      code = code.length < 3 ? "" : code;
    } else if (code === "") {
      code = mark;
    } else if (mark.length === code.length) {
      code = "";
    }
  }
  return { hasText: before.hasText || text.trim() !== "", code, ticks };
};

/** Whether a call in JSON starts here, and not just any JSON. */
const startsJsonCall = (text: TextReader, { names }: Tools): boolean => {
  const start = text.pos;
  const next = (...tokens: string[]): boolean =>
    tokens.every((token) => {
      text.space();
      return text.take(token);
    });
  next("[");
  const isObject = next("{");
  if (next('"type"')) {
    next(":", '"function"', ",");
  }
  const isCall =
    isObject &&
    next('"name"', ":", '"') &&
    text.toolName(names) !== undefined &&
    next('"', ",") &&
    (next('"arguments"') || next('"parameters"'));
  text.pos = start;
  return isCall;
};

/** The next calls in a row of them, if one starts here. */
const readNext = (
  text: TextReader,
  tools: Tools,
  isMarked: boolean,
): ExtractedToolCall[] | null => {
  text.space();
  const isJson = text.at("{") || text.at("[");
  return isJson && (isMarked || startsJsonCall(text, tools))
    ? readJsonCalls(text, tools)
    : readTagged(text, tools);
};

/** The calls of a text that is nothing but calls, maybe in a code block. */
const readOnlyCalls = (
  text: TextReader,
  tools: Tools,
  isMarked: boolean,
): ExtractedToolCall[] | null => {
  text.space();
  const isFenced = text.take("```");
  if (isFenced) {
    text.skip(/[\w+#.-]*/y);
  }
  const calls: ExtractedToolCall[] = [];
  let next = readNext(text, tools, isMarked);
  while (next) {
    calls.push(...next);
    text.skip(/(?:[\s;,]|<\/[^<>]*>|<[|｜][^<>|｜]*end[|｜]>)*/y);
    next = readNext(text, tools, isMarked);
  }
  if (calls.length === 0 || (isFenced && !text.end("```"))) {
    text.waitFor &&= isFenced ? ["```"] : [];
    return null;
  }
  text.space();
  if (text.pos < text.text.length) {
    return null;
  }
  // Text that follows would make it an example.
  text.ranOut = true;
  text.waitFor = undefined;
  return text.final ? calls : null;
};

/** The calls in a wrapper, if there is nothing else in it. */
export const readMarkedCalls = (
  text: string,
  tools: Tools,
): ExtractedToolCall[] =>
  readOnlyCalls(new TextReader(text, 0, true), tools, true) ?? [];

export interface KnownCalls {
  start: number;
  end: number;
  /** Empty if the call may go on. */
  calls: ExtractedToolCall[];
  waitFor?: string[] | undefined;
}

interface Reply {
  text: string;
  /** The same text, with the model's thinking blanked out. */
  visible: string;
  /** Where the text starts that wasn't looked at before. */
  from: number;
  before: TextBefore;
  final: boolean;
}

const resultOf = (
  reader: TextReader,
  start: number,
  calls: ExtractedToolCall[] | null,
): KnownCalls | null =>
  calls
    ? { start, end: reader.pos, calls }
    : reader.ranOut && !reader.final
      ? { start, end: start, calls: [], waitFor: reader.waitFor }
      : null;

const OPENING = new RegExp(
  OPENINGS.map((tag) => tag.replace(/[[\]|]/g, "\\$&")).join("|"),
  "g",
);

/** The first call that is written in a format that models know. */
export const findKnownCalls = (
  { text, visible, from, before, final }: Reply,
  tools: Tools,
): KnownCalls | null => {
  if (tools.names.length === 0) {
    return null;
  }
  const first = visible.slice(from).search(/\S/) + from;
  if (!before.hasText && /[`{[]/.test(visible.charAt(first))) {
    const reader = new TextReader(text, first, final);
    const result = resultOf(reader, first, readOnlyCalls(reader, tools, false));
    if (result) {
      return result;
    }
  }
  let context = before;
  let end = from;
  for (const match of visible.slice(from).matchAll(OPENING)) {
    const start = from + match.index;
    context = textAfter(context, visible.slice(end, start));
    end = start;
    // In a code span or block, it is an example.
    if ((context.code + context.ticks).length > 0) {
      continue;
    }
    const reader = new TextReader(text, start, final);
    const result = resultOf(reader, start, readTagged(reader, tools));
    if (result) {
      return result;
    }
  }
  return null;
};

/** Where the tag of such a call may start at the end of a text, or -1. */
export const openingAtEnd = (text: string): number => {
  const start = Math.max(text.lastIndexOf("<"), text.lastIndexOf("["));
  const tail = text.slice(start);
  return start >= 0 && OPENINGS.some((opening) => opening.startsWith(tail))
    ? start
    : -1;
};
