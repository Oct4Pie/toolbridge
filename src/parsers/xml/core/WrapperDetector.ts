/**
 * Wrapper tag detection and unwrapping
 *
 * Handles <toolbridge_calls> wrapper tags used to group multiple tool calls
 */

import { extractBetweenTags } from "../utils/xmlCleaning.js";

const WRAPPER_START = "<toolbridge_calls>";
const WRAPPER_END = "</toolbridge_calls>";

/**
 * Get wrapper tag configuration
 */
export const getWrapperTags = () => ({
  start: WRAPPER_START,
  end: WRAPPER_END,
  example: `${WRAPPER_START}\n  <tool_name>\n    <parameter>value</parameter>\n  </tool_name>\n${WRAPPER_END}`,
});

/**
 * Check if text contains a toolbridge wrapper
 */
export const hasToolCallWrapper = (text: string | null | undefined): boolean => {
  if (!text) {
    return false;
  }
  return text.includes(WRAPPER_START);
};

const THINK_BLOCK = /◁think▷[\s\S]*?◁\/think▷|<thinking>[\s\S]*?<\/thinking>|<think>[\s\S]*?<\/think>|\[thinking\][\s\S]*?\[\/thinking\]/gi;
const THINK_OPENER = /◁think▷|<thinking>|<think>|\[thinking\]/i;
export const THINK_OPENERS = ["◁think▷", "<thinking>", "<think>", "[thinking]"] as const;

const findThinkOpener = (text: string, from: number, to: number): number => {
  const match = THINK_OPENER.exec(text.slice(from, to));
  return match ? from + match.index : -1;
};

const scanThinking = (text: string): { ranges: Array<[number, number]>; openStart: number } => {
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

/**
 * Ranges of thinking blocks; a block that is never closed runs to the end of the text.
 */
export const findThinkingRanges = (text: string): Array<[number, number]> => scanThinking(text).ranges;

/**
 * Start of a thinking block that is still open, or -1
 */
export const findOpenThinkStart = (text: string): number => scanThinking(text).openStart;

/**
 * Remove thinking blocks, including one that is still open
 */
export const removeThinkingTags = (text: string): string => {
  let out = "";
  let pos = 0;
  for (const [start, end] of findThinkingRanges(text)) {
    out += text.slice(pos, start);
    pos = end;
  }
  return out + text.slice(pos);
};

/**
 * Blank out thinking blocks, keeping offsets intact
 */
export const maskThinkingTags = (text: string): string => {
  let out = "";
  let pos = 0;
  for (const [start, end] of findThinkingRanges(text)) {
    out += text.slice(pos, start) + " ".repeat(end - start);
    pos = end;
  }
  return out + text.slice(pos);
};

/**
 * Extract content from within wrapper tags
 * Returns null if no wrapper found
 * 
 * Strips thinking tags BEFORE extraction to prevent parsing
 * tool calls that appear inside <think></think> blocks (model reasoning).
 * The thinking tags are preserved in the actual output stream - this
 * stripping only affects tool call parsing.
 */
export const unwrapToolCalls = (text: string): string | null => {
  // Strip thinking tags before extraction - tool calls inside <think> are
  // model reasoning/planning, NOT actual tool invocations
  const withoutThinking = removeThinkingTags(text);
  return extractBetweenTags(withoutThinking, WRAPPER_START, WRAPPER_END);
};
