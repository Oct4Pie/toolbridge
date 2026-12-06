import { logger } from "../../../logging/index.js";
import { removeThinkingTags } from "../core/WrapperDetector.js";
import {
  extractToolCall,
  extractToolCallFromWrapper,
  extractToolCallsFromWrapper,
} from "../toolCallParser.js";

import { escapeRegExp } from "./escapeRegExp.js";
import { parseJSONToolCall } from "./jsonFallback.js";

import type { ExtractedToolCall } from "../../../types/index.js";

function stripMarkdownFences(text: string): string {
  let cleaned = text.replace(
    /```(?:xml|json|javascript|typescript|python|bash|sh|text)?\s*\n?/gi,
    "",
  );
  cleaned = cleaned.replace(/\n?```\s*$/g, "");
  return cleaned.trim();
}

function preprocessText(text: string): string {
  let processed = text;

  processed = removeThinkingTags(processed);

  if (processed.includes("```")) {
    processed = stripMarkdownFences(processed);
    logger.debug("[Unified Extraction] Stripped markdown fences from content");
  }

  return processed.trim();
}

export function extractToolCallUnified(
  text: string | null | undefined,
  knownToolNames: string[] = [],
): ExtractedToolCall | null {
  if (!text || typeof text !== "string") {
    return null;
  }

  const processedText = preprocessText(text);

  // This is preferred because it means the model followed instructions
  const wrapperResult = extractToolCallFromWrapper(
    processedText,
    knownToolNames,
  );
  if (wrapperResult) {
    logger.debug(
      `[Unified Extraction] Successfully extracted tool call "${wrapperResult.name}" via wrapper`,
    );
    return wrapperResult;
  }

  const directResult = extractToolCall(processedText, knownToolNames);
  if (directResult) {
    logger.debug(
      `[Unified Extraction] Successfully extracted tool call "${directResult.name}" via direct extraction (no wrapper)`,
    );
    return directResult;
  }

  // Smaller LLMs may output toolName{...} instead of XML
  const jsonResult = parseJSONToolCall(processedText, knownToolNames);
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
): ExtractedToolCall[] {
  if (!text || typeof text !== "string") {
    return [];
  }

  const processedText = preprocessText(text);

  const wrapperResults = extractToolCallsFromWrapper(
    processedText,
    knownToolNames,
  );
  if (wrapperResults.length > 0) {
    logger.debug(
      `[Unified Extraction] Successfully extracted ${wrapperResults.length} tool call(s) via wrapper`,
    );
    return wrapperResults;
  }

  const directResults: ExtractedToolCall[] = [];

  for (const toolName of knownToolNames) {
    const pattern = new RegExp(
      `<\\s*(?:[A-Za-z0-9_.:-]+:)?${escapeRegExp(toolName)}\\b[\\s\\S]*?<\\/${escapeRegExp(toolName)}>`,
      "gi",
    );

    for (const match of processedText.matchAll(pattern)) {
      if (match[0]) {
        const extracted = extractToolCall(match[0], knownToolNames);
        if (extracted) {
          // Avoid duplicates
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

  const jsonResult = parseJSONToolCall(processedText, knownToolNames);
  if (jsonResult) {
    return [jsonResult];
  }

  const singleResult = extractToolCall(processedText, knownToolNames);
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
