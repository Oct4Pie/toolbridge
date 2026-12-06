import { config } from "../../../config.js";
import { logger } from "../../../logging/index.js";
import { attemptPartialToolCallExtraction } from "../../../parsers/xml/index.js";
import { OpenAIConverter } from "../../../translation/converters/openai-simple.js";
import { handleStreamingBackendError } from "../../../utils/http/errorResponseHandler.js";
import {
  createToolCallStreamChunks,
  extractedCalls,
} from "../components/toolCallChunks.js";

import type { OpenAITool, OpenAIStreamChunk } from "../../../types/openai.js";
import type {
  ExtractedToolCall,
  PartialExtractionResult,
  PartialToolCallState,
  StreamProcessor,
} from "../../../types/toolbridge.js";
import type { Response } from "express";

export interface BaseStreamState {
  closed: boolean;
  buffer: string;
  knownToolNames: string[];
  unifiedBuffer: string;
  partialToolCallState: PartialToolCallState | null;
  toolCallAlreadySent: boolean;
  model: string;
  includeUsage: boolean;
  chunkCount: number;
}

export interface ToolExtractionResult {
  handled: boolean;
  prefaceContent?: string | undefined;
  toolCallChunks?: OpenAIStreamChunk[] | undefined;
  toolCalls?: ExtractedToolCall[] | undefined;
  remainder?: string | undefined;
}

export abstract class BaseStreamProcessor implements StreamProcessor {
  public res: Response;
  protected state: BaseStreamState;
  protected readonly openaiConverter: OpenAIConverter;
  protected abstract readonly processorName: string;

  constructor(res: Response) {
    this.res = res;
    this.openaiConverter = new OpenAIConverter();
    this.state = {
      closed: false,
      buffer: "",
      knownToolNames: [],
      unifiedBuffer: "",
      partialToolCallState: null,
      toolCallAlreadySent: false,
      model: "",
      includeUsage: false,
      chunkCount: 0,
    };
  }

  protected initializeSSEHeaders(): void {
    this.res.setHeader("Content-Type", "text/event-stream");
    this.res.setHeader("Cache-Control", "no-cache");
    this.res.setHeader("Connection", "keep-alive");
    this.res.setHeader("Access-Control-Allow-Origin", "*");
    logger.debug(`[${this.processorName}] Initialized`);
  }

  setTools(tools?: OpenAITool[]): void {
    this.state.knownToolNames = (tools ?? [])
      .map((t) => t.function.name)
      .filter((name): name is string => typeof name === "string");
    logger.debug(
      `[${this.processorName}] Known tool names:`,
      this.state.knownToolNames,
    );
  }

  setStreamOptions(options?: { include_usage?: boolean }): void {
    this.state.includeUsage = options?.include_usage ?? false;
    logger.debug(
      `[${this.processorName}] Stream include_usage:`,
      this.state.includeUsage,
    );
  }

  abstract processChunk(chunk: Buffer | string): void;

  private generateToolCallResult(
    extraction: PartialExtractionResult,
    bufferContent: string,
  ): ToolExtractionResult {
    const xmlContent = extraction.content ?? "";
    const idx = extraction.startIndex ?? bufferContent.indexOf(xmlContent);
    const preface = idx > 0 ? bufferContent.substring(0, idx) : "";

    const toolCalls = extractedCalls(extraction);
    const toolCallChunks = createToolCallStreamChunks(
      toolCalls,
      this.state.model || "unknown",
    );

    this.state.toolCallAlreadySent = true;
    const endPos = idx + xmlContent.length;
    const remainder =
      endPos < bufferContent.length ? bufferContent.substring(endPos) : "";
    this.state.unifiedBuffer = remainder;
    this.state.partialToolCallState = null;

    return {
      handled: true,
      prefaceContent: preface || undefined,
      toolCallChunks,
      toolCalls,
      remainder: remainder || undefined,
    };
  }

  protected processToolCallDetection(content: string): ToolExtractionResult {
    if (
      this.state.toolCallAlreadySent ||
      this.state.knownToolNames.length === 0
    ) {
      return { handled: false };
    }

    this.state.unifiedBuffer += content;

    const extraction = attemptPartialToolCallExtraction(
      this.state.unifiedBuffer,
      this.state.knownToolNames,
      this.state.partialToolCallState,
    );

    if (extraction.complete && extraction.toolCall) {
      return this.generateToolCallResult(extraction, this.state.unifiedBuffer);
    }

    this.state.partialToolCallState = extraction.partialState ?? null;

    if (!this.state.partialToolCallState?.mightBeToolCall) {
      const contentToFlush = this.state.unifiedBuffer;
      this.state.unifiedBuffer = "";
      return { handled: false, prefaceContent: contentToFlush };
    }

    const max = config.performance.maxToolCallBufferSize;
    if (this.state.unifiedBuffer.length > max) {
      this.state.unifiedBuffer = this.state.unifiedBuffer.slice(-max);
    }

    return { handled: true };
  }

  protected flushUnifiedBuffer(): string | null {
    if (!this.state.unifiedBuffer) {
      return null;
    }
    const content = this.state.unifiedBuffer;
    this.state.unifiedBuffer = "";
    this.state.partialToolCallState = null;
    return content;
  }

  protected finalizeToolCallDetection(): ToolExtractionResult {
    if (
      this.state.toolCallAlreadySent ||
      this.state.knownToolNames.length === 0 ||
      !this.state.unifiedBuffer
    ) {
      const remaining = this.flushUnifiedBuffer();
      return { handled: false, prefaceContent: remaining ?? undefined };
    }

    const extraction = attemptPartialToolCallExtraction(
      this.state.unifiedBuffer,
      this.state.knownToolNames,
      this.state.partialToolCallState,
      { final: true },
    );

    if (extraction.complete && extraction.toolCall) {
      const result = this.generateToolCallResult(
        extraction,
        this.state.unifiedBuffer,
      );
      this.state.unifiedBuffer = "";
      return result;
    }

    const remaining = this.flushUnifiedBuffer();
    return { handled: false, prefaceContent: remaining ?? undefined };
  }

  protected sendSSE(chunk: OpenAIStreamChunk): void {
    if (this.state.closed) {
      return;
    }

    try {
      this.res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      this.state.chunkCount++;
    } catch (e) {
      logger.error(
        `[${this.processorName}] Failed to write SSE chunk:`,
        (e as Error).message,
      );
      this.end();
    }
  }

  protected createContentChunk(content: string): OpenAIStreamChunk {
    return this.openaiConverter.createStreamChunk(
      null,
      this.state.model || "unknown",
      content,
      null,
    );
  }

  abstract end(): void;

  closeStream(message?: string | null): void {
    if (message) {
      logger.debug(
        `[${this.processorName}] Closing stream with message:`,
        message,
      );
    }
    this.end();
  }

  closeStreamWithError(errorMessage: string): void {
    handleStreamingBackendError(
      this.res,
      new Error(errorMessage),
      this.processorName,
      `Stream error: ${errorMessage}`,
    );
    this.state.closed = true;
  }

  protected isClosed(): boolean {
    return this.state.closed;
  }

  protected markClosed(): void {
    this.state.closed = true;
  }
}
