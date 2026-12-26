import { logger } from "../../../logging/index.js";
import { CallDetector } from "../../../parsers/callDetector.js";
import { toolSchemasOf } from "../../../parsers/xml/index.js";
import { OpenAIConverter } from "../../../translation/converters/openai-simple.js";
import { handleStreamingBackendError } from "../../../utils/http/errorResponseHandler.js";
import { noteReply } from "../../../utils/http/requestLog.js";

import type { OpenAITool, OpenAIStreamChunk } from "../../../types/openai.js";
import type {
  StreamProcessor,
  ToolSchemas,
} from "../../../types/toolbridge.js";
import type { Response } from "express";

export const CUT_OFF = "Backend stream ended before completion";
/** An SSE comment. */
export const SSE_KEEP_ALIVE = ": keep-alive\n\n";

export interface BaseStreamState {
  closed: boolean;
  buffer: string;
  knownToolNames: string[];
  toolSchemas?: ToolSchemas;
  model: string;
  includeUsage: boolean;
  chunkCount: number;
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
    this.state.toolSchemas = toolSchemasOf(tools ?? []);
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

  keepAlive(): void {
    if (!this.state.closed) {
      this.res.write(SSE_KEEP_ALIVE);
    }
  }

  protected createDetector(): CallDetector {
    return new CallDetector(this.state.knownToolNames, this.state.toolSchemas);
  }

  protected sendSSE(chunk: OpenAIStreamChunk): void {
    if (this.state.closed) {
      return;
    }

    try {
      this.res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      noteReply(this.res, chunk);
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

  /** Sends the text held back and then the error, and closes the stream. */
  protected abstract fail(message: string): void;

  closeStreamWithError(errorMessage: string): void {
    if (this.res.headersSent) {
      this.fail(errorMessage);
      return;
    }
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
