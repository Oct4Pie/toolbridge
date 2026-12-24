import { logger } from "../../../logging/index.js";
import { locateToolCalls } from "../core/CallLocator.js";
import { readAllCalls } from "../core/CallReader.js";
import { removeThinkingTags } from "../core/WrapperDetector.js";
import { extractorsFor } from "../toolCallParser.js";

import { parseJSONReply } from "./jsonFallback.js";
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

export function extractToolCallsUnified(
  text: string | null | undefined,
  knownToolNames: string[] = [],
  schemas?: ToolSchemas,
): ExtractedToolCall[] {
  if (!text || typeof text !== "string") {
    return [];
  }

  const processedText = preprocessText(text, knownToolNames);
  const extractors = extractorsFor(schemas);

  const calls = readAllCalls(processedText, knownToolNames, extractors);
  if (calls.length > 0) {
    logger.debug(`[Unified Extraction] Extracted ${calls.length} tool call(s)`);
    return calls;
  }

  // What follows a call that was cut off is part of its arguments.
  const cutOff = locateToolCalls(processedText, knownToolNames)[0];
  const call = cutOff
    ? extractors.extractOne(processedText.slice(cutOff.start), [cutOff.name])
    : extractors.extractOne(processedText, knownToolNames);
  return call ? [call] : parseJSONReply(processedText, knownToolNames);
}

export function extractToolCallUnified(
  text: string | null | undefined,
  knownToolNames: string[] = [],
  schemas?: ToolSchemas,
): ExtractedToolCall | null {
  return extractToolCallsUnified(text, knownToolNames, schemas)[0] ?? null;
}
