import { logger } from "../../../logging/index.js";
import { locateToolCalls, type CallLocation } from "../core/CallLocator.js";
import { removeThinkingTags } from "../core/WrapperDetector.js";
import {
  extractToolCall,
  extractToolCallFromWrapper,
  extractToolCallsFromWrapper,
} from "../toolCallParser.js";

import { escapeRegExp } from "./escapeRegExp.js";
import { parseJSONToolCall } from "./jsonFallback.js";
import { removeFencesAroundCalls } from "./markdownFences.js";

import type { ExtractedToolCall, ToolSchemas } from "../../../types/index.js";

function preprocessText(text: string, knownToolNames: string[]): string {
  let processed = text;

  processed = removeThinkingTags(processed);

  if (processed.includes("```")) {
    processed = removeFencesAroundCalls(processed, knownToolNames);
    logger.debug("[Unified Extraction] Stripped markdown fences from content");
  }

  return processed.trim();
}

/**
 * The calls outside a wrapper, and where to look when none of them can be read.
 * What follows a call that was cut off is part of its arguments.
 */
function locateDirectCalls(
  text: string,
  knownToolNames: string[],
): {
  calls: CallLocation[];
  rest: { text: string; toolNames: string[] };
} {
  const calls = locateToolCalls(text, knownToolNames);
  const first = calls[0];
  return {
    calls,
    rest: first
      ? { text: text.slice(first.start), toolNames: [first.name] }
      : { text, toolNames: knownToolNames },
  };
}

export function extractToolCallUnified(
  text: string | null | undefined,
  knownToolNames: string[] = [],
  schemas?: ToolSchemas,
): ExtractedToolCall | null {
  if (!text || typeof text !== "string") {
    return null;
  }

  const processedText = preprocessText(text, knownToolNames);

  const wrapperResult = extractToolCallFromWrapper(
    processedText,
    knownToolNames,
    schemas,
  );
  if (wrapperResult) {
    logger.debug(
      `[Unified Extraction] Successfully extracted tool call "${wrapperResult.name}" via wrapper`,
    );
    return wrapperResult;
  }

  const { calls, rest } = locateDirectCalls(processedText, knownToolNames);
  const first = calls[0];
  const directResult = extractToolCall(
    first?.complete ? processedText.slice(first.start, first.end) : rest.text,
    rest.toolNames,
    schemas,
  );
  if (directResult) {
    logger.debug(
      `[Unified Extraction] Successfully extracted tool call "${directResult.name}" via direct extraction (no wrapper)`,
    );
    return directResult;
  }

  const jsonResult = parseJSONToolCall(rest.text, rest.toolNames);
  if (jsonResult) {
    return jsonResult;
  }

  logger.debug(
    "[Unified Extraction] No tool call found via wrapper, direct, or JSON extraction",
  );
  return null;
}

export function extractToolCallsUnified(
  text: string | null | undefined,
  knownToolNames: string[] = [],
  schemas?: ToolSchemas,
): ExtractedToolCall[] {
  if (!text || typeof text !== "string") {
    return [];
  }

  const processedText = preprocessText(text, knownToolNames);

  const wrapperResults = extractToolCallsFromWrapper(
    processedText,
    knownToolNames,
    schemas,
  );
  if (wrapperResults.length > 0) {
    logger.debug(
      `[Unified Extraction] Successfully extracted ${wrapperResults.length} tool call(s) via wrapper`,
    );
    return wrapperResults;
  }

  const directResults: ExtractedToolCall[] = [];
  const { calls, rest } = locateDirectCalls(processedText, knownToolNames);

  for (const toolName of knownToolNames) {
    const pattern = new RegExp(
      `<\\s*(?:[A-Za-z0-9_.:-]+:)?${escapeRegExp(toolName)}\\b[\\s\\S]*?<\\/${escapeRegExp(toolName)}>`,
      "gi",
    );

    for (const match of processedText.matchAll(pattern)) {
      const call = calls.find(
        ({ start, end }) => start <= match.index && match.index < end,
      );
      if (call && call.start !== match.index) {
        continue; // Text in another call's arguments.
      }
      if (match[0]) {
        const extracted = extractToolCall(
          call?.complete ? processedText.slice(call.start, call.end) : match[0],
          knownToolNames,
          schemas,
        );
        if (extracted) {
          const isDuplicate = directResults.some(
            (existing) =>
              existing.name === extracted.name &&
              JSON.stringify(existing.arguments) ===
                JSON.stringify(extracted.arguments),
          );
          if (!isDuplicate) {
            directResults.push(extracted);
          }
        }
      }
    }
  }

  if (directResults.length > 0) {
    logger.debug(
      `[Unified Extraction] Successfully extracted ${directResults.length} tool call(s) via direct extraction (no wrapper)`,
    );
    return directResults;
  }

  const jsonResult = parseJSONToolCall(rest.text, rest.toolNames);
  if (jsonResult) {
    return [jsonResult];
  }

  const singleResult = extractToolCall(rest.text, rest.toolNames, schemas);
  if (singleResult) {
    logger.debug(
      `[Unified Extraction] Successfully extracted single tool call "${singleResult.name}" via direct extraction`,
    );
    return [singleResult];
  }

  logger.debug(
    "[Unified Extraction] No tool calls found via wrapper, direct, or JSON extraction",
  );
  return [];
}
