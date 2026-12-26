import { logger } from "../../../logging/index.js";
import { locateToolCalls } from "../core/CallLocator.js";
import { hasMadeUpResult, readAllCalls } from "../core/CallReader.js";
import { removeThinkingTags } from "../core/WrapperDetector.js";
import {
  attemptPartialToolCallExtraction,
  extractorsFor,
} from "../toolCallParser.js";

import { parseJSONReply } from "./jsonFallback.js";
import { removeFencesAroundCalls } from "./markdownFences.js";

import type {
  ExtractedToolCall,
  PartialExtractionResult,
  PartialToolCallState,
  ToolSchemas,
} from "../../../types/index.js";

function preprocessText(text: string, knownToolNames: string[]): string {
  let processed = text;

  processed = removeThinkingTags(processed, knownToolNames);

  if (processed.includes("```")) {
    processed = removeFencesAroundCalls(processed, knownToolNames);
    logger.debug("[Unified Extraction] Stripped markdown fences from content");
  }

  return processed.trim();
}

/** The calls of a reply whose first one is in a format that models know. */
function readKnownFirst(
  reply: string,
  knownToolNames: string[],
  schemas: ToolSchemas | undefined,
): ExtractedToolCall[] {
  const calls: ExtractedToolCall[] = [];
  let state: PartialToolCallState | null = null;
  let rest = reply;
  for (;;) {
    const next: PartialExtractionResult = attemptPartialToolCallExtraction(
      rest,
      knownToolNames,
      state,
      { final: true, schemas },
    );
    const { toolCalls = [], startIndex = 0, content = "" } = next;
    if (
      toolCalls.length === 0 ||
      (calls.length === 0 && !next.isKnownFormat) ||
      (calls.length > 0 && hasMadeUpResult(rest.slice(0, startIndex)))
    ) {
      return calls;
    }
    calls.push(...toolCalls);
    rest = rest.slice(startIndex + content.length);
    state = next.partialState ?? null;
  }
}

export function extractToolCallsUnified(
  text: string | null | undefined,
  knownToolNames: string[] = [],
  schemas?: ToolSchemas,
): ExtractedToolCall[] {
  if (!text || typeof text !== "string") {
    return [];
  }

  const known = readKnownFirst(text, knownToolNames, schemas);
  if (known.length > 0) {
    return known;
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

/** The text before the first tool call in a reply, as streaming passes it on. */
export function textBeforeCalls(
  reply: string,
  knownToolNames: string[],
): string {
  const { startIndex = 0 } = attemptPartialToolCallExtraction(
    reply,
    knownToolNames,
    null,
    { final: true },
  );
  const text = reply.slice(0, startIndex);
  // Without the call, a code block that was opened for it has no end.
  const isBlockOpen = text.split("```").length % 2 === 0;
  const kept = isBlockOpen ? text.replace(/```\w*\s*$/, "") : text;
  return kept.trim() === "" ? "" : kept;
}

export function extractToolCallUnified(
  text: string | null | undefined,
  knownToolNames: string[] = [],
  schemas?: ToolSchemas,
): ExtractedToolCall | null {
  return extractToolCallsUnified(text, knownToolNames, schemas)[0] ?? null;
}
