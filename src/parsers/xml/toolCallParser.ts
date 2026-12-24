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
import { parseJSONToolCall } from "./utils/jsonFallback.js";
import { unwrapFencedArguments } from "./utils/markdownFences.js";
import { preprocessForParsing } from "./utils/xmlCleaning.js";
import { parseStartTag, readUntil } from "./utils/xmlParsing.js";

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
  const startsWithCall =
    leadingTag !== null && knownToolSet.has(leadingTag.local.toLowerCase());
  const processed = startsWithCall ? trimmed : preprocessForParsing(text);
  if (!processed) {
    logger.debug("[XML Parser] No `<` character found. Not XML.");
    return null;
  }

  let working = processed;

  if (!working.startsWith("<") || !working.endsWith(">")) {
    if (knownToolNames.length > 0) {
      const candidates = startsWithCall ? [leadingTag.local] : knownToolNames;
      const toolRegexPattern = candidates
        .map(escapeRegExp)
        .map((name) => `<\\s*${name}[\\s\\S]*?<\\/${name}>`)
        .join("|");
      const toolFindRegex = new RegExp(`(${toolRegexPattern})`, "i");
      const potentialToolMatch = working.match(toolFindRegex);

      if (potentialToolMatch?.[0]) {
        working = potentialToolMatch[0];
      } else {
        const lenientToolRegexPattern = candidates
          .map(escapeRegExp)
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

  let chosen: {
    name: string;
    local: string;
    region: { start: number; openEnd: number; closeStart: number; end: number };
  } | null = null;

  if (working.startsWith("<")) {
    const rootStart = parseStartTag(working, 0);
    if (rootStart) {
      const local = rootStart.local.toLowerCase();
      const matchTool = knownToolNames.find(
        (tool) => tool.toLowerCase() === local,
      );
      if (matchTool) {
        const region = findBalancedElement(working, local, 0);
        const resolvedRegion =
          region ?? synthesizeRegionForUnbalancedElement(working, rootStart);
        if (resolvedRegion) {
          chosen = { name: matchTool, local, region: resolvedRegion };
        }
      }
    }
  }

  if (!chosen) {
    let earliest: { idx: number; tool: string } | null = null;
    for (const tool of knownToolNames) {
      const regex = new RegExp(
        `<\\s*(?:[A-Za-z0-9_.-]+:)?${escapeRegExp(tool)}\\b`,
        "i",
      );
      const match = regex.exec(working);
      if (match && (earliest === null || match.index < earliest.idx)) {
        earliest = { idx: match.index, tool };
      }
    }

    if (earliest) {
      const local = earliest.tool.toLowerCase();
      const startAtIdx = parseStartTag(working, earliest.idx);
      if (startAtIdx?.local.toLowerCase() === local) {
        const region = findBalancedElement(working, local, earliest.idx);
        const resolvedRegion =
          region ?? synthesizeRegionForUnbalancedElement(working, startAtIdx);
        if (resolvedRegion) {
          chosen = { name: earliest.tool, local, region: resolvedRegion };
        }
      }
    }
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

  const unwrapped = unwrapToolCalls(text, knownToolNames);
  if (!unwrapped) {
    return null;
  }

  return extractToolCall(unwrapped, knownToolNames, schemas);
};

const findTopLevelToolElements = (
  inner: string,
  knownToolNames: string[],
): string[] => {
  const known = normalizeKnownToolNames(knownToolNames);
  const snippets: string[] = [];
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
    const isKnown = known.has(startTag.local.toLowerCase());
    const region =
      findBalancedElement(inner, startTag.local, lt) ??
      (isKnown ? synthesizeRegionForUnbalancedElement(inner, startTag) : null);
    if (!region) {
      pointer = startTag.end;
      continue;
    }
    if (isKnown) {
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

  const unwrapped = unwrapToolCalls(text, knownToolNames);
  if (!unwrapped) {
    return [];
  }

  const results: ExtractedToolCall[] = [];
  for (const snippet of findTopLevelToolElements(unwrapped, knownToolNames)) {
    const toolCall = extractToolCall(snippet, knownToolNames, schemas);
    if (toolCall) {
      results.push(toolCall);
    }
  }

  if (results.length > 0) {
    return results;
  }

  const singleCall = extractToolCall(unwrapped, knownToolNames, schemas);
  return singleCall ? [singleCall] : [];
};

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
): PartialExtractionResult => {
  const extractOne = (
    text: string,
    tools: string[],
  ): ExtractedToolCall | null =>
    extractToolCall(text, tools, options.schemas) ??
    parseJSONToolCall(text, tools);

  return attemptPartialExtraction(
    content,
    knownToolNames,
    previousState,
    {
      extractOne,
      extractWrapped: (text, tools) =>
        extractToolCallsFromWrapper(text, tools, options.schemas),
    },
    options.final ?? false,
    options.added,
  );
};

export { getWrapperTags, hasToolCallWrapper };
