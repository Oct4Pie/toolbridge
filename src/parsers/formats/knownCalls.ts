import { escapeRegExp } from "../xml/utils/escapeRegExp.js";

import {
  readFunctionCall,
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
  if (isObject && next('"tool_calls"')) {
    const isList = next(":", "[", "{");
    text.pos = start;
    return isList;
  }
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
    : (readTagged(text, tools) ?? readFunctionCall(text, tools));
};

/** The backticks here, if there are any. A language may follow them. */
const readFence = (text: TextReader): string | undefined => {
  text.space();
  const fence = ["```", "``", "`"].find((ticks) => text.take(ticks));
  if (fence === "```") {
    text.skip(/[\w+#.-]*/y);
  }
  return fence;
};

/** The calls of a text that is nothing but calls, maybe in a code block. */
export const readOnlyCalls = (
  text: TextReader,
  tools: Tools,
  isMarked = false,
): ExtractedToolCall[] | null => {
  const fence = readFence(text);
  const calls: ExtractedToolCall[] = [];
  let next = readNext(text, tools, isMarked);
  while (next) {
    calls.push(...next);
    text.skip(/(?:[\s;,]|<\/[^<>]*>|<[|｜][^<>|｜]*end[|｜]>)*/y);
    next = readNext(text, tools, isMarked);
  }
  if (calls.length === 0 || (fence && !text.end(fence))) {
    text.waitFor &&= fence ? [fence] : [];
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
  isComplete: boolean,
): ExtractedToolCall[] =>
  readOnlyCalls(new TextReader(text, 0, true, isComplete), tools, true) ?? [];

/** The calls written as name({...}), whatever is around them. */
export const parseFunctionCalls = (
  text: string,
  tools: Tools,
): ExtractedToolCall[] => {
  const names = tools.names.map(escapeRegExp).join("|");
  const opening = new RegExp(`(?<![\\w.-])(?:${names})\\s*\\(?\\s*{`, "gi");
  const calls: ExtractedToolCall[] = [];
  for (let match = opening.exec(text); match; match = opening.exec(text)) {
    const reader = new TextReader(text, match.index, true);
    const found = readFunctionCall(reader, tools);
    if (reader.ranOut) {
      break; // Cut off, so whatever follows is part of its arguments.
    }
    calls.push(...(found ?? []));
    opening.lastIndex = found ? reader.pos : opening.lastIndex;
  }
  return calls;
};
