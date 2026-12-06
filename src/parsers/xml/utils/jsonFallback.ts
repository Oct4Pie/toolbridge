import { logger } from "../../../logging/index.js";

import { escapeRegExp } from "./escapeRegExp.js";

import type { ExtractedToolCall } from "../../../types/index.js";

function extractBalancedJSON(text: string, startIndex: number): string | null {
  let braceCount = 0;
  let inString = false;
  let escape = false;
  let started = false;
  let endIndex = -1;

  for (let i = startIndex; i < text.length; i++) {
    const char = text[i];

    if (escape) {
      escape = false;
      continue;
    }

    if (char === "\\") {
      escape = true;
      continue;
    }

    if (char === '"' && !escape) {
      inString = !inString;
      continue;
    }

    if (!inString) {
      if (char === "{") {
        braceCount++;
        started = true;
      } else if (char === "}") {
        braceCount--;
        if (started && braceCount === 0) {
          endIndex = i + 1;
          break;
        }
      }
    }
  }

  if (endIndex !== -1) {
    return text.substring(startIndex, endIndex);
  }
  return null;
}

/**
 * Try to parse JSON-style tool call: toolName{"param":"value"} or toolName({"param":"value"})
 * This handles smaller LLMs that output JSON instead of XML.
 */
export function parseJSONToolCall(
  text: string,
  knownToolNames: string[],
): ExtractedToolCall | null {
  if (!text || knownToolNames.length === 0) {
    return null;
  }

  for (const toolName of knownToolNames) {
    const escapedName = escapeRegExp(toolName);

    const startPattern = new RegExp(`${escapedName}\\s*(?:\\(?\\s*)?({)`, "i");
    const match = text.match(startPattern);

    if (match?.index !== undefined) {
      const braceIndex = text.indexOf("{", match.index);

      if (braceIndex !== -1) {
        const jsonStr = extractBalancedJSON(text, braceIndex);

        if (jsonStr) {
          try {
            const cleanedJson = jsonStr
              .replace(/'/g, '"')
              .replace(/(\w+):/g, '"$1":')
              .replace(/,\s*}/g, "}");

            const args = JSON.parse(cleanedJson);
            logger.debug(
              `[JSON Fallback] Successfully extracted tool call "${toolName}" via JSON fallback`,
            );
            return {
              name: toolName,
              arguments: args,
            };
          } catch {
            continue;
          }
        }
      }
    }
  }

  return null;
}
