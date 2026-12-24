import { escapeRegExp } from "../utils/escapeRegExp.js";

import {
  locateToolElement,
  wrapperContents,
  type CallLocation,
} from "./CallLocator.js";

const WRAPPER_START = "<toolbridge_calls>";
const WRAPPER_END = "</toolbridge_calls>";

export const getWrapperTags = () => ({
  start: WRAPPER_START,
  end: WRAPPER_END,
  example: `${WRAPPER_START}\n  <tool_name>\n    <parameter>value</parameter>\n  </tool_name>\n${WRAPPER_END}`,
});

export const hasToolCallWrapper = (
  text: string | null | undefined,
): boolean => {
  if (!text) {
    return false;
  }
  return text.includes(WRAPPER_START);
};

export const THINK_OPENERS = [
  "◁think▷",
  "<thinking>",
  "<think>",
  "[thinking]",
] as const;

const THINK_OPENER = /◁think▷|<thinking>|<think>|\[thinking\]/gi;

const closerOf = (opener: string): RegExp =>
  new RegExp(escapeRegExp(opener.replace(/^./, "$&/")), "i");

/** The model's thinking. In a tool's arguments, such tags are text. */
const scanThinking = (
  text: string,
  knownToolNames: string[],
): { ranges: Array<[number, number]>; openStart: number } => {
  const ranges: Array<[number, number]> = [];
  const opener = new RegExp(THINK_OPENER);
  const unclosed = new Set<number>();
  let call: CallLocation | null | undefined;
  let from = 0;
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    const start = match.index;
    while (call === undefined || (call && call.end <= start)) {
      call = locateToolElement(
        text,
        knownToolNames,
        call?.end ?? from,
        unclosed,
      );
    }
    if (call && call.start < start) {
      opener.lastIndex = call.end;
      continue;
    }
    const inner = start + match[0].length;
    const closer = closerOf(match[0]).exec(text.slice(inner));
    if (!closer) {
      ranges.push([start, text.length]);
      return { ranges, openStart: start };
    }
    from = inner + closer.index + closer[0].length;
    ranges.push([start, from]);
    opener.lastIndex = from;
    if (call && call.start < from) {
      call = undefined; // It was only part of the thinking.
    }
  }
  return { ranges, openStart: -1 };
};

export const findOpenThinkStart = (
  text: string,
  knownToolNames: string[],
): number => scanThinking(text, knownToolNames).openStart;

const replaceThinking = (
  text: string,
  knownToolNames: string[],
  replacement: (length: number) => string,
): string => {
  let out = "";
  let pos = 0;
  for (const [start, end] of scanThinking(text, knownToolNames).ranges) {
    out += text.slice(pos, start) + replacement(end - start);
    pos = end;
  }
  return out + text.slice(pos);
};

export const removeThinkingTags = (
  text: string,
  knownToolNames: string[],
): string => replaceThinking(text, knownToolNames, () => "");

/** Blanks out the thinking, so that positions stay the same. */
export const maskThinkingTags = (
  text: string,
  knownToolNames: string[],
): string =>
  replaceThinking(text, knownToolNames, (length) => " ".repeat(length));

/** What is in each wrapper, in the order written. */
export const unwrapToolCalls = (
  text: string,
  knownToolNames: string[],
): string[] =>
  wrapperContents(removeThinkingTags(text, knownToolNames), knownToolNames)
    .map((content) => content.trim().replace(/^```\w*\s*/, ""))
    .filter((content) => content.startsWith("<") && content.includes(">"));
