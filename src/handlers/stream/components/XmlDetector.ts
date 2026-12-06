import { logger } from "../../../logging/index.js";
import { attemptPartialToolCallExtraction } from "../../../parsers/xml/index.js";

import type {
  PartialToolCallState,
  ExtractedToolCall,
} from "../../../types/index.js";

export interface XmlDetectionResult {
  hasXml: boolean;
  xmlContent?: string;
  wrapperType?: "toolbridge" | "wrapper" | null;
  contentBefore?: string;
  contentAfter?: string;
}

export interface XmlExtractionResult {
  complete: boolean;
  toolCall?: ExtractedToolCall | undefined;
  content?: string | undefined;
  partialState: PartialToolCallState | null;
}

export class XmlDetector {
  hasPotentialToolCall(text: string): boolean {
    return (
      text.includes("<tool_call") ||
      text.includes("<function_call") ||
      text.includes("<toolbridge") ||
      text.includes("<wrapper")
    );
  }

  detect(text: string): XmlDetectionResult {
    if (!this.hasPotentialToolCall(text)) {
      return { hasXml: false };
    }

    const hasToolbridge = text.includes("<toolbridge");
    const hasWrapper = text.includes("<wrapper");

    const wrapperType = hasToolbridge
      ? "toolbridge"
      : hasWrapper
        ? "wrapper"
        : null;

    logger.debug(
      `[XML DETECTOR] Detected potential XML tool call (wrapper: ${wrapperType})`,
    );

    return {
      hasXml: true,
      xmlContent: text,
      wrapperType,
    };
  }

  extract(
    text: string,
    knownToolNames: string[],
    partialState: PartialToolCallState | null = null,
  ): XmlExtractionResult {
    const extraction = attemptPartialToolCallExtraction(
      text,
      knownToolNames,
      partialState,
    );

    if (extraction.complete && extraction.toolCall) {
      logger.debug(
        `[XML DETECTOR] Complete tool call extracted: ${extraction.toolCall.name}`,
      );
    } else if (extraction.partialState) {
      logger.debug(`[XML DETECTOR] Partial tool call detected, buffering...`);
    }

    const result: XmlExtractionResult = {
      complete: extraction.complete,
      partialState: extraction.partialState ?? null,
    };

    if (extraction.toolCall !== undefined) {
      result.toolCall = extraction.toolCall;
    }

    if (extraction.content !== undefined) {
      result.content = extraction.content;
    }

    return result;
  }
}
