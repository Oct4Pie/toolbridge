import { logger } from "../../logging/index.js";

import { buildArgumentsFromXml } from "./core/ParameterExtractor.js";
import { readRawText, takesRawText } from "./core/rawText.js";
import {
  getWrapperTags,
  hasToolCallWrapper,
  unwrapToolCalls,
} from "./core/WrapperDetector.js";
import {
  findBalancedElement,
  synthesizeRegionForUnbalancedElement,
} from "./core/XmlBalancer.js";
import { attemptPartialToolCallExtraction as attemptPartialExtraction } from "./processing/PartialToolExtractor.js";
import { escapeRegExp } from "./utils/escapeRegExp.js";
import { unwrapFencedArguments } from "./utils/markdownFences.js";
import { preprocessForParsing } from "./utils/xmlCleaning.js";
import { parseStartTag, readUntil, toolNameIn } from "./utils/xmlParsing.js";

import type { CallExtractors } from "./core/CallReader.js";
import type {
  ExtractedToolCall,
  PartialExtractionResult,
  PartialToolCallState,
  ToolSchemas,
} from "../../types/index.js";

const normalizeKnownToolNames = (knownToolNames: string[]): Set<string> => {
  return new Set(knownToolNames.map((name) => name.toLowerCase()));
};

export const extractToolCall = (
  text: string | null | undefined,
  knownToolNames: string[] = [],
  schemas?: ToolSchemas,
): ExtractedToolCall | null => {
  if (!text || typeof text !== "string") {
    logger.debug("[XML Parser] Empty or invalid input text.");
    return null;
  }

  logger.debug(
    `[XML Parser] Attempting to extract tool call from text (length: ${text.length})`,
  );
  const knownToolSet = normalizeKnownToolNames(knownToolNames);

  // Anything that needs cleaning comes before the call, not inside it.
  const trimmed = text.trim();
  const leadingTag = trimmed.startsWith("<") ? parseStartTag(trimmed, 0) : null;
  const leadingTool = leadingTag && toolNameIn(leadingTag.name, knownToolSet);
  const processed = leadingTool ? trimmed : preprocessForParsing(text);
  if (!processed) {
    logger.debug("[XML Parser] No `<` character found. Not XML.");
    return null;
  }

  let working = processed;

  if (!working.startsWith("<") || !working.endsWith(">")) {
    if (knownToolNames.length > 0) {
      const candidates = (leadingTool ? [leadingTool] : knownToolNames)
        .map(escapeRegExp)
        .filter((name) => new RegExp(`</${name}`, "i").test(working));
      if (candidates.length === 0) {
        return null;
      }
      const toolRegexPattern = candidates
        .map((name) => `<\\s*${name}[\\s\\S]*?<\\/${name}>`)
        .join("|");
      const toolFindRegex = new RegExp(`(${toolRegexPattern})`, "i");
      const potentialToolMatch = working.match(toolFindRegex);

      if (potentialToolMatch?.[0]) {
        working = potentialToolMatch[0];
      } else {
        const lenientToolRegexPattern = candidates
          .map((name) => `<\\s*${name}[\\s\\S]*?<\\/${name}>?`)
          .join("|");
        const lenientToolFindRegex = new RegExp(
          `(${lenientToolRegexPattern})`,
          "i",
        );
        const lenientMatch = working.match(lenientToolFindRegex);

        if (lenientMatch?.[0]) {
          let matched = lenientMatch[0];
          if (!matched.endsWith(">")) {
            matched = matched + ">";
          }
          working = matched;
        } else {
          return null;
        }
      }
    } else {
      return null;
    }
  }

  const callAt = (index: number) => {
    const tag = parseStartTag(working, index);
    const local = tag ? toolNameIn(tag.name, knownToolSet) : undefined;
    const name = knownToolNames.find((tool) => tool.toLowerCase() === local);
    return tag && local && name
      ? {
          name,
          local,
          region:
            findBalancedElement(working, local, index) ??
            synthesizeRegionForUnbalancedElement(working, tag),
        }
      : null;
  };

  let chosen = working.startsWith("<") ? callAt(0) : null;
  if (!chosen) {
    const starts = knownToolNames.map((tool) =>
      working.search(
        new RegExp(`<\\s*(?:[A-Za-z0-9_.-]+:)?${escapeRegExp(tool)}\\b`, "i"),
      ),
    );
    const found = starts.filter((start) => start >= 0);
    chosen = found.length > 0 ? callAt(Math.min(...found)) : null;
  }

  if (!chosen) {
    logger.debug("[XML Parser] No matching tool element found after scanning.");
    return null;
  }

  const inner = unwrapFencedArguments(
    working.slice(chosen.region.openEnd, chosen.region.closeStart),
  );
  const schema = schemas?.get(chosen.local);
  const fields = buildArgumentsFromXml(inner, {
    rawToolNames: knownToolSet,
    rootToolName: chosen.local,
    schema,
  });
  const argumentsObject = takesRawText(schema)
    ? { input: readRawText(inner, fields) }
    : fields;

  logger.debug(
    `[XML Parser] Successfully extracted parameters for '${chosen.name}'`,
  );

  return {
    name: chosen.name,
    arguments: argumentsObject,
  };
};

export const extractToolCallFromWrapper = (
  text: string | null | undefined,
  knownToolNames: string[] = [],
  schemas?: ToolSchemas,
): ExtractedToolCall | null => {
  if (!text || typeof text !== "string") {
    return null;
  }

  const unwrapped = unwrapToolCalls(text, knownToolNames)[0];
  return unwrapped ? extractToolCall(unwrapped, knownToolNames, schemas) : null;
};

const findTopLevelToolElements = (
  inner: string,
  knownToolNames: string[],
): string[] => {
  const known = normalizeKnownToolNames(knownToolNames);
  const snippets: string[] = [];
  const unclosed = new Set<number>();
  let pointer = 0;
  while (pointer < inner.length) {
    const lt = inner.indexOf("<", pointer);
    if (lt < 0) {
      break;
    }
    if (inner.startsWith("<!--", lt)) {
      pointer = readUntil(inner, lt + 4, "-->");
      continue;
    }
    if (inner.startsWith("<![CDATA[", lt)) {
      pointer = readUntil(inner, lt + 9, "]]>");
      continue;
    }
    if (inner.startsWith("<?", lt)) {
      pointer = readUntil(inner, lt + 2, "?>");
      continue;
    }
    const startTag = parseStartTag(inner, lt);
    if (!startTag) {
      pointer = lt + 1;
      continue;
    }
    const tool = toolNameIn(startTag.name, known);
    const region =
      findBalancedElement(inner, tool ?? startTag.local, lt, unclosed) ??
      (tool ? synthesizeRegionForUnbalancedElement(inner, startTag) : null);
    if (!region) {
      pointer = startTag.end;
      continue;
    }
    if (tool) {
      snippets.push(inner.slice(region.start, region.end));
    }
    pointer = Math.max(region.end, startTag.end);
  }
  return snippets;
};

export const extractToolCallsFromWrapper = (
  text: string | null | undefined,
  knownToolNames: string[] = [],
  schemas?: ToolSchemas,
): ExtractedToolCall[] => {
  if (!text || typeof text !== "string") {
    return [];
  }

  return unwrapToolCalls(text, knownToolNames).flatMap((unwrapped) => {
    const calls = findTopLevelToolElements(unwrapped, knownToolNames).flatMap(
      (snippet) => extractToolCall(snippet, knownToolNames, schemas) ?? [],
    );
    return calls.length > 0
      ? calls
      : (extractToolCall(unwrapped, knownToolNames, schemas) ?? []);
  });
};

/** How to read a call once it is found, with its arguments' declared types. */
export const extractorsFor = (schemas?: ToolSchemas): CallExtractors => ({
  extractOne: (text, tools) => extractToolCall(text, tools, schemas),
  extractWrapped: (text, tools) =>
    extractToolCallsFromWrapper(text, tools, schemas),
});

export const attemptPartialToolCallExtraction = (
  content: string,
  knownToolNames: string[] = [],
  previousState: PartialToolCallState | null = null,
  options: {
    final?: boolean;
    schemas?: ToolSchemas | undefined;
    /** What was added to the content since the previous state. */
    added?: string;
  } = {},
): PartialExtractionResult =>
  attemptPartialExtraction(
    content,
    knownToolNames,
    previousState,
    extractorsFor(options.schemas),
    options.final ?? false,
    options.added,
  );

export { getWrapperTags, hasToolCallWrapper };
