/**
 * Partial/incomplete tool call extraction for streaming
 *
 * Handles incomplete XML in streaming scenarios where tool calls
 * arrive chunk by chunk.
 */

import { config } from "../../../config.js";
import { logger } from "../../../logging/index.js";
import { findOpenThinkStart, maskThinkingTags, THINK_OPENERS } from "../core/WrapperDetector.js";
import { escapeRegExp } from "../utils/escapeRegExp.js";
import { detectPotentialToolCall } from "../utils/toolCallDetection.js";

import { htmlStartRegex } from "./HtmlFilter.js";

import type {
  ExtractedToolCall,
  PartialExtractionResult,
  PartialToolCallState,
  ToolCallDetectionResult,
} from "../../../types/index.js";

const MAX_BUFFER_SIZE = config.performance.maxToolCallBufferSize;
const WRAPPER_OPEN = "<toolbridge_calls";
const WRAPPER_CLOSE = "</toolbridge_calls>";
// Enough trailing text to catch a close tag split across chunks
const CARRY_TAIL = 16;

export interface PartialExtractors {
  extractOne: (text: string, knownToolNames: string[]) => ExtractedToolCall | null;
  extractWrapped: (text: string, knownToolNames: string[]) => ExtractedToolCall[];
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
  buffer: '',
  identifiedToolName: null,
  ...(thinkCarry ? { thinkCarry } : {}),
});

/**
 * Context for the next buffer when `text` ends inside a think block
 */
const nextThinkCarry = (text: string): string => {
  const openStart = findOpenThinkStart(text);
  if (openStart < 0) {
    return "";
  }
  const head = text.slice(openStart).toLowerCase();
  const opener = THINK_OPENERS.find((o) => head.startsWith(o)) ?? "<think>";
  return opener + text.slice(Math.max(openStart + opener.length, text.length - CARRY_TAIL));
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
  const match = new RegExp(`<\\s*${name}\\b|${name}\\s*\\(?\\s*\\{`, 'i').exec(text);
  return match?.index ?? 0;
};

/**
 * Find a tool call that follows leading HTML content
 */
const findCallAfterHtml = (
  text: string,
  knownToolNames: string[],
  extractOne: PartialExtractors["extractOne"],
): FoundCalls | null => {
  for (const toolName of knownToolNames) {
    const start = text.indexOf(`<${toolName}`);
    if (start > 0) {
      const closing = new RegExp(`</${escapeRegExp(toolName)}>`, 'i').exec(text.slice(start));
      if (closing) {
        const end = start + closing.index + closing[0].length;
        const extracted = extractOne(text.slice(start, end), knownToolNames);
        if (extracted?.name.toLowerCase() === toolName.toLowerCase()) {
          return { calls: [extracted], start, end };
        }
      }
    }
  }
  return null;
};

/**
 * Find complete tool calls and the span they occupy
 */
const findCompleteToolCalls = (
  text: string,
  detection: ToolCallDetectionResult,
  knownToolNames: string[],
  extractors: PartialExtractors,
  final: boolean,
): FoundCalls | null => {
  const wrapperStart = text.indexOf(WRAPPER_OPEN);
  if (wrapperStart >= 0) {
    const closeIdx = text.indexOf(WRAPPER_CLOSE, wrapperStart);
    // Wait for the whole wrapper so every call in it is emitted together
    if (closeIdx < 0 && !final) {
      return null;
    }
    const end = closeIdx < 0 ? text.length : closeIdx + WRAPPER_CLOSE.length;
    const span = text.slice(wrapperStart, end);
    const calls = extractors.extractWrapped(closeIdx < 0 ? span + WRAPPER_CLOSE : span, knownToolNames);
    if (calls.length > 0) {
      return { calls, start: wrapperStart, end };
    }
    const single = extractors.extractOne(span, knownToolNames);
    return single ? { calls: [single], start: wrapperStart, end } : null;
  }

  if (detection.rootTagName) {
    const root = detection.rootTagName.toLowerCase();
    for (const toolName of knownToolNames) {
      if (toolName.toLowerCase() !== root) {
        continue;
      }
      const name = escapeRegExp(toolName);
      const tagRegex = new RegExp(`<${name}[^>]*?>[\\s\\S]*?<\\/${name}>`, 'gi');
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
      return { calls: [extracted], start: locateToolStart(text, extracted.name), end: text.length };
    }
  }

  return null;
};

/**
 * Attempt to extract a partial/incomplete tool call from streaming content
 *
 * Text inside think blocks is ignored. A think block left open by text the caller
 * already flushed is tracked through `partialState.thinkCarry`.
 *
 * @param content - Current accumulated content
 * @param knownToolNames - List of known tool names
 * @param previousState - State from previous extraction attempt
 * @param extractors - Complete-call extractors (injected to avoid a circular dependency)
 * @param final - The stream has ended; accept a wrapper that was never closed
 */
export const attemptPartialToolCallExtraction = (
  content: string,
  knownToolNames: string[],
  previousState: PartialToolCallState | null,
  extractors: PartialExtractors,
  final = false,
): PartialExtractionResult => {
  const carry = previousState?.thinkCarry ?? "";
  const full = carry + content;
  const visible = maskThinkingTags(full);

  const found = (result: FoundCalls, offset: number): PartialExtractionResult => {
    const start = result.start + offset;
    const end = result.end + offset;
    return {
      complete: true,
      ...(result.calls[0] ? { toolCall: result.calls[0] } : {}),
      toolCalls: result.calls,
      content: full.slice(start, end),
      startIndex: start - carry.length,
    };
  };
  const flush = (): PartialExtractionResult => ({ complete: false, partialState: resetState(nextThinkCarry(full)) });

  const htmlMatch = visible.match(htmlStartRegex);
  if (htmlMatch) {
    logger.debug(`[XML Parser] Content starts with common HTML tag "${htmlMatch[1]}" - skipping extraction`);
    const afterHtml = findCallAfterHtml(visible, knownToolNames, extractors.extractOne);
    return afterHtml ? found(afterHtml, 0) : flush();
  }

  let working = visible;
  let offset = 0;

  if (working.length > MAX_BUFFER_SIZE) {
    logger.debug(`[XML Parser] Buffer size (${working.length} chars) exceeds maximum (${MAX_BUFFER_SIZE}). Resetting buffer.`);
    offset = working.length - MAX_BUFFER_SIZE;
    working = working.substring(offset);
    if (!detectPotentialToolCall(working, knownToolNames).mightBeToolCall) {
      return flush();
    }
  }

  const detection: ToolCallDetectionResult = detectPotentialToolCall(working, knownToolNames);

  if (detection.rootTagName && !detection.mightBeToolCall) {
    logger.debug(`[XML Parser] Tag "${detection.rootTagName}" confirmed not to be a tool call. Not buffering content.`);
    return flush();
  }

  if (previousState?.mightBeToolCall && !detection.mightBeToolCall) {
    logger.debug('[XML Parser] Previously buffered content is now confirmed not to be a tool call. Resetting buffer.');
    return flush();
  }

  if (detection.mightBeToolCall) {
    try {
      const calls = findCompleteToolCalls(working, detection, knownToolNames, extractors, final);
      if (calls) {
        return found(calls, offset);
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.debug('[XML Parser] Error during tool call extraction:', message);
    }
  }

  const buffering = !final && (detection.mightBeToolCall || endsWithPartialThinkOpener(working));
  if (!buffering) {
    return flush();
  }

  return {
    complete: false,
    partialState: {
      rootTag: detection.rootTagName,
      isPotential: detection.isPotential,
      mightBeToolCall: true,
      buffer: content,
      identifiedToolName: detection.rootTagName ?? previousState?.identifiedToolName ?? null,
      ...(carry ? { thinkCarry: carry } : {}),
    },
  };
};
