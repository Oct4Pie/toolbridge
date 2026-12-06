import { logger } from "../../../logging/index.js";
import { removeThinkingTags } from "../core/WrapperDetector.js";

import { escapeRegExp } from "./escapeRegExp.js";

import type { ToolCallDetectionResult } from "../../../types/index.js";

const createNegativeResult = (): ToolCallDetectionResult => ({
  isPotential: false,
  isCompletedXml: false,
  rootTagName: null,
  confidence: 0,
  mightBeToolCall: false,
});

export function detectPotentialToolCall(
  content: string | null | undefined,
  knownToolNames: string[] = [],
): ToolCallDetectionResult {
  if (!content) {
    return createNegativeResult();
  }

  const contentWithoutThinking = removeThinkingTags(content);

  const contentPreview =
    contentWithoutThinking.length > 200
      ? contentWithoutThinking.substring(0, 100) +
        "..." +
        contentWithoutThinking.substring(contentWithoutThinking.length - 100)
      : contentWithoutThinking;
  logger.debug(
    `[TOOL DETECTOR] Checking content (${contentWithoutThinking.length} chars): ${contentPreview}`,
  );

  if (contentWithoutThinking.includes("ToolCalls")) {
    logger.debug("[TOOL DETECTOR] Found 'ToolCalls' marker in content");
  }

  const trimmed = contentWithoutThinking.trim();

  let contentToCheck = trimmed;
  let isCodeBlock = false;

  const codeBlockMatch = trimmed.match(/```(?:xml)[\s\n]?([\s\S]*?)[\s\n]?```/);

  const codeBlockContent = codeBlockMatch?.[1];
  if (codeBlockContent?.includes("<") ?? false) {
    contentToCheck = codeBlockContent ?? contentToCheck;
    isCodeBlock = true;
  }

  const hasOpeningAngle = contentToCheck.includes("<");
  if (!hasOpeningAngle) {
    return createNegativeResult();
  }

  const hasWrapperStart = contentToCheck.includes("<toolbridge_calls");
  const hasWrapperEnd = contentToCheck.includes("</toolbridge_calls>");

  const partialWrapperMatch = contentToCheck.match(
    /<(toolbridge_call|toolbridge_cal|toolbridge_ca|toolbridge_c|toolbridge_|toolbridge|toolbridg|toolbrid|toolbri|toolbr|toolb|tool)$/i,
  );
  const isPartialWrapper = partialWrapperMatch !== null;

  if (hasWrapperStart || isPartialWrapper) {
    if (isPartialWrapper) {
      logger.debug(
        `[TOOL DETECTOR] Detected partial wrapper tag "<${partialWrapperMatch?.[1]}" - buffering`,
      );
    } else {
      logger.debug(
        "[TOOL DETECTOR] Detected <toolbridge_calls> wrapper - marking as potential tool call",
      );
    }

    const isWrapperComplete = hasWrapperEnd;

    let foundToolInWrapper: string | null = null;
    for (const toolName of knownToolNames) {
      if (contentToCheck.includes(`<${toolName}`)) {
        foundToolInWrapper = toolName;
        break;
      }
    }

    return {
      isPotential: true,
      isCompletedXml: isWrapperComplete,
      rootTagName: foundToolInWrapper ?? "toolbridge_calls",
      confidence: isWrapperComplete ? 0.9 : isPartialWrapper ? 0.4 : 0.7,
      mightBeToolCall: true,
    };
  }

  if (knownToolNames.length === 0) {
    const potentialToolCallPatterns =
      /<(?:tool_call|function_call|invoke|ToolCalls?)\b/i;
    if (potentialToolCallPatterns.test(contentToCheck)) {
      logger.warn(
        "[TOOL DETECTOR] Detected potential tool call XML pattern but knownToolNames is empty. " +
          "This may indicate tools were not passed correctly to the request.",
      );
      logger.debug(
        `[TOOL DETECTOR] Content preview: "${contentToCheck.substring(0, 100)}..."`,
      );
    }
  }

  const xmlStartIndex = contentToCheck.indexOf("<");
  const potentialXml = contentToCheck.substring(xmlStartIndex);

  // Match opening tags (with or without attributes) that are properly formed
  // Allows: <search>, <search attr="val">, <search/>
  const properXmlTagRegex =
    /<[a-zA-Z0-9_.-]+(?:(?:\s+[a-zA-Z0-9_.-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^>\s]+))?)*\s*|\s*)(?:\/?>)/;
  const hasProperXmlTag = properXmlTagRegex.test(potentialXml);

  if (!hasProperXmlTag) {
    if (trimmed.endsWith("<")) {
      logger.debug(
        "[TOOL DETECTOR] Detected trailing '<' - buffering as potential tag start",
      );
      return {
        isPotential: true,
        isCompletedXml: false,
        rootTagName: null,
        confidence: 0.1,
        mightBeToolCall: true,
      };
    }

    const incompleteTagMatch = potentialXml.match(/^<([a-zA-Z0-9_.-]+)$/);
    if (incompleteTagMatch?.[1] && knownToolNames.length > 0) {
      const partialTagName = incompleteTagMatch[1];
      if (partialTagName) {
        const matchedTool = knownToolNames.find((toolName) =>
          toolName.toLowerCase().startsWith(partialTagName.toLowerCase()),
        );
        if (matchedTool) {
          logger.debug(
            `[TOOL DETECTOR] Detected incomplete tag "<${partialTagName}" that matches known tool "${matchedTool}" - buffering`,
          );
          return {
            isPotential: true,
            isCompletedXml: false,
            rootTagName: matchedTool,
            confidence: 0.3,
            mightBeToolCall: true,
          };
        }
      }
    }

    for (const toolName of knownToolNames) {
      const jsonPatterns = [
        new RegExp(`${escapeRegExp(toolName)}\\s*\\{`, "i"),
        new RegExp(`${escapeRegExp(toolName)}\\s*\\(\\s*\\{`, "i"),
      ];

      for (const pattern of jsonPatterns) {
        if (pattern.test(contentToCheck)) {
          const jsonMatch = contentToCheck.match(
            new RegExp(
              `${escapeRegExp(toolName)}\\s*(?:\\(\\s*)?(\\{[\\s\\S]*?\\})`,
              "i",
            ),
          );
          const isComplete = jsonMatch !== null;

          logger.debug(
            `[TOOL DETECTOR] Detected JSON format tool call "${toolName}" - complete: ${isComplete}`,
          );
          return {
            isPotential: true,
            isCompletedXml: isComplete,
            rootTagName: toolName,
            confidence: isComplete ? 0.8 : 0.4,
            mightBeToolCall: true,
          };
        }
      }
    }

    return createNegativeResult();
  }

  let rootTagName: string | null = null;

  // Allow incomplete tags (e.g., "<sea" without closing ">") for streaming
  const rootTagMatch = potentialXml.match(
    /<(?:[a-zA-Z0-9_.-]+:)?([a-zA-Z0-9_.-]+(?:_[a-zA-Z0-9_.-]+)*)(?:[\s/>]|$)/,
  );

  if (rootTagMatch?.[1]) {
    rootTagName = rootTagMatch[1];

    const commonHtmlTags = [
      "div",
      "span",
      "p",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "ul",
      "ol",
      "li",
      "table",
      "tr",
      "td",
      "th",
      "a",
      "img",
      "style",
      "script",
      "link",
      "meta",
      "title",
      "head",
      "body",
      "html",
      "form",
      "input",
      "button",
      "textarea",
      "select",
      "option",
    ] as const;

    if (
      commonHtmlTags.includes(
        rootTagName.toLowerCase() as (typeof commonHtmlTags)[number],
      )
    ) {
      logger.debug(
        `[TOOL DETECTOR] Detected common HTML tag "${rootTagName}" - immediately rejecting as tool call`,
      );
      return {
        isPotential: false,
        isCompletedXml: false,
        rootTagName: rootTagName,
        confidence: 0,
        mightBeToolCall: false,
      };
    }

    if (!knownToolNames.includes(rootTagName)) {
      logger.debug(
        `[TOOL DETECTOR] XML tag "${rootTagName}" is not a recognized tool name - ignoring as potential tool call`,
      );
    }
  } else {
    return {
      isPotential: false,
      isCompletedXml: false,
      rootTagName: null,
      confidence: 0,
      mightBeToolCall: false,
    };
  }

  const exactMatchKnownTool = knownToolNames.includes(rootTagName);

  // For streaming: allow prefix matches only if tag is at least 3 chars and incomplete
  // (e.g., "sea" matches "search", but not "s" or "se" to avoid false positives)
  const isIncomplete =
    !trimmed.includes(`</${rootTagName}>`) && !trimmed.includes("/>");
  const prefixMatchKnownTool =
    rootTagName.length >= 3 &&
    isIncomplete &&
    knownToolNames.some((toolName) =>
      toolName.toLowerCase().startsWith(rootTagName.toLowerCase()),
    );

  const matchesKnownTool = exactMatchKnownTool || prefixMatchKnownTool;

  if (isCodeBlock) {
    logger.debug(
      `[TOOL DETECTOR] Content in code block - requiring exact match: ${exactMatchKnownTool}`,
    );
  } else {
    logger.debug(
      `[TOOL DETECTOR] Tool name match: exact=${exactMatchKnownTool}, prefix=${prefixMatchKnownTool}`,
    );
  }

  if (!matchesKnownTool) {
    return {
      isPotential: false,
      isCompletedXml: false,
      rootTagName: rootTagName,
      confidence: 0,
      mightBeToolCall: false,
    };
  }

  let hasMatchingClosingTag = false;
  let hasIncompleteClosingTag = false;

  if (exactMatchKnownTool) {
    hasMatchingClosingTag = trimmed.includes(`</${rootTagName}>`);
    if (!hasMatchingClosingTag) {
      const incompletePattern = new RegExp(
        `</${escapeRegExp(rootTagName)}\\s*$`,
        "i",
      );
      hasIncompleteClosingTag = incompletePattern.test(trimmed);
    }
  } else if (prefixMatchKnownTool) {
    hasMatchingClosingTag = knownToolNames.some((toolName) => {
      if (toolName.toLowerCase().startsWith(rootTagName.toLowerCase())) {
        return trimmed.includes(`</${toolName}>`);
      }
      return false;
    });
    if (!hasMatchingClosingTag) {
      hasIncompleteClosingTag = knownToolNames.some((toolName) => {
        if (toolName.toLowerCase().startsWith(rootTagName.toLowerCase())) {
          const incompletePattern = new RegExp(
            `</${escapeRegExp(toolName)}\\s*$`,
            "i",
          );
          return incompletePattern.test(trimmed);
        }
        return false;
      });
    }
  }

  const isSelfClosing = potentialXml.includes("/>") && !hasMatchingClosingTag;

  const isPotential = true;

  const isCompleteXml =
    hasMatchingClosingTag || hasIncompleteClosingTag || isSelfClosing;

  let confidence = 0.5;
  if (exactMatchKnownTool) {
    confidence += 0.3;
  } else if (prefixMatchKnownTool) {
    confidence += 0.1;
  }
  if (isCompleteXml) {
    confidence += 0.2;
  }

  logger.debug(
    `[TOOL DETECTOR] Content sample: "${trimmed.substring(0, 50)}..." (${
      trimmed.length
    } chars)`,
  );
  logger.debug(
    `[TOOL DETECTOR] Root tag: "${
      rootTagName
    }", Matches known tool: ${matchesKnownTool}, In code block: ${isCodeBlock}`,
  );
  logger.debug(
    `[TOOL DETECTOR] Has closing tag: ${hasMatchingClosingTag}, Incomplete closing: ${hasIncompleteClosingTag}, Self-closing: ${isSelfClosing}`,
  );
  logger.debug(
    `[TOOL DETECTOR] Is potential: ${isPotential}, Is complete: ${isCompleteXml}`,
  );

  return {
    isPotential: isPotential,
    isCompletedXml: isCompleteXml,
    rootTagName: rootTagName,
    confidence: confidence,
    mightBeToolCall: isPotential,
  };
}
