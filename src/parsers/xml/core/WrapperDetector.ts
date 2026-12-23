import { wrapperContents } from "./CallLocator.js";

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

const THINK_BLOCK =
  /◁think▷[\s\S]*?◁\/think▷|<thinking>[\s\S]*?<\/thinking>|<think>[\s\S]*?<\/think>|\[thinking\][\s\S]*?\[\/thinking\]/gi;
const THINK_OPENER = /◁think▷|<thinking>|<think>|\[thinking\]/i;
export const THINK_OPENERS = [
  "◁think▷",
  "<thinking>",
  "<think>",
  "[thinking]",
] as const;

const findThinkOpener = (text: string, from: number, to: number): number => {
  const match = THINK_OPENER.exec(text.slice(from, to));
  return match ? from + match.index : -1;
};

const scanThinking = (
  text: string,
): { ranges: Array<[number, number]>; openStart: number } => {
  const ranges: Array<[number, number]> = [];
  let gapStart = 0;
  for (const match of text.matchAll(THINK_BLOCK)) {
    const start = match.index ?? 0;
    const open = findThinkOpener(text, gapStart, start);
    if (open >= 0) {
      ranges.push([open, text.length]);
      return { ranges, openStart: open };
    }
    ranges.push([start, start + match[0].length]);
    gapStart = start + match[0].length;
  }
  const open = findThinkOpener(text, gapStart, text.length);
  if (open >= 0) {
    ranges.push([open, text.length]);
  }
  return { ranges, openStart: open };
};

export const findThinkingRanges = (text: string): Array<[number, number]> =>
  scanThinking(text).ranges;

export const findOpenThinkStart = (text: string): number =>
  scanThinking(text).openStart;

export const removeThinkingTags = (text: string): string => {
  let out = "";
  let pos = 0;
  for (const [start, end] of findThinkingRanges(text)) {
    out += text.slice(pos, start);
    pos = end;
  }
  return out + text.slice(pos);
};

export const maskThinkingTags = (text: string): string => {
  let out = "";
  let pos = 0;
  for (const [start, end] of findThinkingRanges(text)) {
    out += text.slice(pos, start) + " ".repeat(end - start);
    pos = end;
  }
  return out + text.slice(pos);
};

export const unwrapToolCalls = (
  text: string,
  knownToolNames: string[],
): string | null => {
  const contents = wrapperContents(removeThinkingTags(text), knownToolNames)
    .map((content) => content.trim().replace(/^```\w*\s*/, ""))
    .filter((content) => content.startsWith("<") && content.includes(">"));
  return contents.at(-1) ?? null;
};
