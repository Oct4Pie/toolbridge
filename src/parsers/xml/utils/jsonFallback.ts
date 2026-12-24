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

function parseArguments(json: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(json);
  } catch {
    try {
      return JSON.parse(
        json
          .replace(/'/g, '"')
          .replace(/(\w+):/g, '"$1":')
          .replace(/,\s*}/g, "}"),
      );
    } catch {
      return undefined;
    }
  }
}

interface JSONCalls {
  calls: ExtractedToolCall[];
  /** The text without the calls. */
  rest: string;
}

function readJSONCalls(text: string, knownToolNames: string[]): JSONCalls {
  const calls: ExtractedToolCall[] = [];
  let rest = "";
  let pointer = 0;
  const names = knownToolNames.map(escapeRegExp).join("|");
  const opening = new RegExp(`(?<![\\w.-])(${names})\\s*(\\(?)\\s*(?={)`, "gi");
  for (let match = opening.exec(text); match; match = opening.exec(text)) {
    const [, written = "", parenthesis] = match;
    const json = extractBalancedJSON(text, opening.lastIndex);
    if (json === null) {
      break; // Cut off, so whatever follows is part of its arguments.
    }
    const args = parseArguments(json);
    const name = knownToolNames.find(
      (tool) => tool.toLowerCase() === written.toLowerCase(),
    );
    if (args === undefined || name === undefined) {
      continue;
    }
    calls.push({ name, arguments: args });
    rest += text.slice(pointer, match.index);
    pointer = opening.lastIndex + json.length;
    if (parenthesis) {
      pointer += /^\s*\)?/.exec(text.slice(pointer))?.[0].length ?? 0;
    }
    opening.lastIndex = pointer;
  }
  return { calls, rest: rest + text.slice(pointer) };
}

/** The calls written as name({...}), whatever is around them. */
export function parseJSONCalls(
  text: string,
  knownToolNames: string[],
): ExtractedToolCall[] {
  return knownToolNames.length > 0
    ? readJSONCalls(text, knownToolNames).calls
    : [];
}

/**
 * The calls of a reply that is nothing but calls written as name({...}). With
 * other text around it, such a call may be an example.
 */
export function parseJSONReply(
  text: string,
  knownToolNames: string[],
): ExtractedToolCall[] {
  const reply = text
    .trim()
    .replace(/^(`{1,3})(?:\w*\n)?([\s\S]*)\1$/, "$2")
    .trim();
  const startsWithCall = knownToolNames.some((name) =>
    reply.toLowerCase().startsWith(name.toLowerCase()),
  );
  if (!startsWithCall) {
    return [];
  }
  const { calls, rest } = readJSONCalls(reply, knownToolNames);
  return /^[\s;,]*$/.test(rest) ? calls : [];
}
