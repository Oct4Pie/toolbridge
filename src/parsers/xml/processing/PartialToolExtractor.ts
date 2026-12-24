import { logger } from "../../../logging/index.js";
import {
  locateCall,
  locateToolCalls,
  type CallLocation,
} from "../core/CallLocator.js";
import {
  findOpenThinkStart,
  maskThinkingTags,
  THINK_OPENERS,
} from "../core/WrapperDetector.js";
import { escapeRegExp } from "../utils/escapeRegExp.js";
import { detectPotentialToolCall } from "../utils/toolCallDetection.js";

import { htmlStartRegex } from "./HtmlFilter.js";

import type {
  ExtractedToolCall,
  PartialExtractionResult,
  PartialToolCallState,
  ToolCallDetectionResult,
} from "../../../types/index.js";

const WRAPPER_OPEN = "<toolbridge_calls";
const WRAPPER_CLOSE = "</toolbridge_calls>";
const CARRY_TAIL = 16;

export interface PartialExtractors {
  extractOne: (
    text: string,
    knownToolNames: string[],
  ) => ExtractedToolCall | null;
  extractWrapped: (
    text: string,
    knownToolNames: string[],
  ) => ExtractedToolCall[];
}

interface FoundCalls {
  calls: ExtractedToolCall[];
  start: number;
  end: number;
}

const resetState = (thinkCarry: string): PartialToolCallState => ({
  rootTag: null,
  isPotential: false,
  mightBeToolCall: false,
  buffer: "",
  identifiedToolName: null,
  ...(thinkCarry ? { thinkCarry } : {}),
});

const nextThinkCarry = (text: string): string => {
  const openStart = findOpenThinkStart(text);
  if (openStart < 0) {
    return "";
  }
  const head = text.slice(openStart).toLowerCase();
  const opener = THINK_OPENERS.find((o) => head.startsWith(o)) ?? "<think>";
  return (
    opener +
    text.slice(Math.max(openStart + opener.length, text.length - CARRY_TAIL))
  );
};

const endsWithPartialThinkOpener = (text: string): boolean => {
  const lower = text.toLowerCase();
  return THINK_OPENERS.some((opener) => {
    for (let n = opener.length - 1; n >= 2; n--) {
      if (lower.endsWith(opener.slice(0, n))) {
        return true;
      }
    }
    return false;
  });
};

const locateToolStart = (text: string, toolName: string): number => {
  const name = escapeRegExp(toolName);
  const match = new RegExp(`<\\s*${name}\\b|${name}\\s*\\(?\\s*\\{`, "i").exec(
    text,
  );
  return match?.index ?? 0;
};

const readCall = (
  text: string,
  call: CallLocation,
  knownToolNames: string[],
  extractors: PartialExtractors,
): FoundCalls | null => {
  const { start, end } = call;
  const span = text.slice(start, end);
  if (!call.complete) {
    const calls = locateToolCalls(span, knownToolNames).flatMap(
      (inner) =>
        extractors.extractOne(span.slice(inner.start, inner.end), [
          inner.name,
        ]) ?? [],
    );
    return calls.length > 0 ? { calls, start, end } : null;
  }
  if (call.kind === "wrapper") {
    const calls = extractors.extractWrapped(
      span.endsWith(WRAPPER_CLOSE) ? span : span + WRAPPER_CLOSE,
      knownToolNames,
    );
    if (calls.length > 0) {
      return { calls, start, end };
    }
  }
  const single = extractors.extractOne(span, knownToolNames);
  return single ? { calls: [single], start, end } : null;
};

const findCallAfterHtml = (
  text: string,
  knownToolNames: string[],
  extractOne: PartialExtractors["extractOne"],
): FoundCalls | null => {
  const call = locateCall(text, knownToolNames);
  if (!call?.complete) {
    return null;
  }
  const { start, end } = call;
  const extracted = extractOne(text.slice(start, end), knownToolNames);
  return extracted ? { calls: [extracted], start, end } : null;
};

const findCompleteToolCalls = (
  text: string,
  detection: ToolCallDetectionResult,
  knownToolNames: string[],
  extractors: PartialExtractors,
  final: boolean,
): FoundCalls | null => {
  const call = locateCall(text, knownToolNames);
  if (call) {
    if (!call.complete && !final) {
      return null;
    }
    if (call.complete || call.kind === "wrapper") {
      return readCall(text, call, knownToolNames, extractors);
    }
    // Cut off, so whatever follows is part of its arguments.
    const extracted = detection.isCompletedXml
      ? extractors.extractOne(text.slice(call.start), [call.name])
      : null;
    return extracted
      ? { calls: [extracted], start: call.start, end: text.length }
      : null;
  }

  if (detection.rootTagName) {
    const root = detection.rootTagName.toLowerCase();
    for (const toolName of knownToolNames) {
      if (toolName.toLowerCase() !== root) {
        continue;
      }
      const name = escapeRegExp(toolName);
      const tagRegex = new RegExp(
        `<${name}[^>]*?>[\\s\\S]*?<\\/${name}>`,
        "gi",
      );
      for (const match of text.matchAll(tagRegex)) {
        const extracted = extractors.extractOne(match[0], knownToolNames);
        if (extracted?.name.toLowerCase() === root) {
          const start = match.index ?? 0;
          return { calls: [extracted], start, end: start + match[0].length };
        }
      }
    }
  }

  if (detection.isCompletedXml) {
    const extracted = extractors.extractOne(text, knownToolNames);
    if (extracted) {
      return {
        calls: [extracted],
        start: locateToolStart(text, extracted.name),
        end: text.length,
      };
    }
  }

  return null;
};

const closingTagsFor = (
  text: string,
  rootTag: string | null,
  knownToolNames: string[],
): string[] | undefined => {
  if (text.includes(`${WRAPPER_OPEN}>`)) {
    return [WRAPPER_CLOSE];
  }
  const root = rootTag?.toLowerCase();
  if (!root || !knownToolNames.some((name) => name.toLowerCase() === root)) {
    return undefined;
  }
  // A self-closing tag has no closing tag to wait for.
  return new RegExp(`<${escapeRegExp(root)}(?:\\s[^>]*[^/>])?>`, "i").test(text)
    ? [`</${root}`, WRAPPER_CLOSE]
    : undefined;
};

const tailFor = (text: string, closingTags: string[]): string =>
  text.slice(1 - Math.max(...closingTags.map((tag) => tag.length)));

/** The new state if the added text can't have completed the call. */
const stillOpen = (
  content: string,
  added: string,
  state: PartialToolCallState,
): PartialToolCallState | null => {
  const { closingTags, tail = "" } = state;
  const recent = tail + added;
  const lower = recent.toLowerCase();
  return !closingTags || closingTags.some((tag) => lower.includes(tag))
    ? null
    : { ...state, buffer: content, tail: tailFor(recent, closingTags) };
};

// The caller may have emitted an open think block. Carry its state across buffers.
export const attemptPartialToolCallExtraction = (
  content: string,
  knownToolNames: string[],
  previousState: PartialToolCallState | null,
  extractors: PartialExtractors,
  final = false,
  added?: string,
): PartialExtractionResult => {
  const open =
    !final && previousState && added !== undefined
      ? stillOpen(content, added, previousState)
      : null;
  if (open) {
    return { complete: false, partialState: open };
  }

  const carry = previousState?.thinkCarry ?? "";
  const full = carry + content;
  const visible = maskThinkingTags(full);

  const found = (result: FoundCalls): PartialExtractionResult => ({
    complete: true,
    ...(result.calls[0] ? { toolCall: result.calls[0] } : {}),
    toolCalls: result.calls,
    content: full.slice(result.start, result.end),
    startIndex: result.start - carry.length,
  });
  const flush = (): PartialExtractionResult => ({
    complete: false,
    partialState: resetState(nextThinkCarry(full)),
  });

  const htmlMatch = visible.match(htmlStartRegex);
  if (htmlMatch && !visible.includes(WRAPPER_OPEN)) {
    logger.debug(
      `[XML Parser] Content starts with common HTML tag "${htmlMatch[1]}" - skipping extraction`,
    );
    const afterHtml = findCallAfterHtml(
      visible,
      knownToolNames,
      extractors.extractOne,
    );
    return afterHtml ? found(afterHtml) : flush();
  }

  const detection: ToolCallDetectionResult = detectPotentialToolCall(
    visible,
    knownToolNames,
  );

  if (detection.rootTagName && !detection.mightBeToolCall) {
    logger.debug(
      `[XML Parser] Tag "${detection.rootTagName}" confirmed not to be a tool call. Not buffering content.`,
    );
    return flush();
  }

  if (previousState?.mightBeToolCall && !detection.mightBeToolCall) {
    logger.debug(
      "[XML Parser] Previously buffered content is now confirmed not to be a tool call. Resetting buffer.",
    );
    return flush();
  }

  if (detection.mightBeToolCall) {
    try {
      const calls = findCompleteToolCalls(
        visible,
        detection,
        knownToolNames,
        extractors,
        final,
      );
      if (calls) {
        return found(calls);
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "Unknown error";
      logger.debug("[XML Parser] Error during tool call extraction:", message);
    }
  }

  const buffering =
    !final &&
    (detection.mightBeToolCall || endsWithPartialThinkOpener(visible));
  if (!buffering) {
    return flush();
  }

  const closingTags = closingTagsFor(
    visible,
    detection.rootTagName,
    knownToolNames,
  );
  return {
    complete: false,
    partialState: {
      rootTag: detection.rootTagName,
      isPotential: detection.isPotential,
      mightBeToolCall: true,
      buffer: content,
      identifiedToolName:
        detection.rootTagName ?? previousState?.identifiedToolName ?? null,
      ...(carry ? { thinkCarry: carry } : {}),
      ...(closingTags
        ? { closingTags, tail: tailFor(content, closingTags) }
        : {}),
    },
  };
};
