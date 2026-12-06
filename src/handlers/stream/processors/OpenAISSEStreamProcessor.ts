import { logger } from "../../../logging/index.js";
import { parseSSEDataLine } from "../../../utils/http/index.js";
import { BaseStreamProcessor } from "../base/BaseStreamProcessor.js";

import type { OpenAIStreamChunk } from "../../../types/openai.js";
import type { Response } from "express";

export class OpenAISSEStreamProcessor extends BaseStreamProcessor {
  protected readonly processorName = "OpenAI SSE Processor";
  private totalPromptTokens: number = 0;
  private totalCompletionTokens: number = 0;

  constructor(res: Response) {
    super(res);
    this.initializeSSEHeaders();
  }

  processChunk(chunk: Buffer | string): void {
    if (this.isClosed()) {
      return;
    }

    const chunkStr = chunk.toString("utf-8");
    this.state.buffer += chunkStr;

    const lines = this.state.buffer.split("\n");
    this.state.buffer = lines[lines.length - 1] ?? "";

    for (let i = 0; i < lines.length - 1; i++) {
      const line = lines[i] ?? "";
      this.processLine(line);
    }
  }

  private processLine(line: string): void {
    if (!line.trim()) {
      return;
    }

    const data = parseSSEDataLine(line);
    if (data === null) {
      logger.debug(
        `[${this.processorName}] Ignoring non-data SSE line:`,
        line.substring(0, 50),
      );
      return;
    }

    if (data === "[DONE]") {
      logger.debug(`[${this.processorName}] Received [DONE]`);
      if (this.state.toolCallAlreadySent) {
        this.emitFinalChunk();
        this.end();
        return;
      }
      const finalResult = this.finalizeToolCallDetection();
      if (finalResult.handled && finalResult.toolCallChunks) {
        if (finalResult.prefaceContent) {
          const prefaceChunk = this.createContentChunk(
            finalResult.prefaceContent,
          );
          this.sendSSE(prefaceChunk);
        }
        for (const tc of finalResult.toolCallChunks) {
          this.sendSSE(tc);
        }
        logger.debug(
          `[${this.processorName}] Finalized tool call at stream end`,
        );
      } else if (finalResult.prefaceContent) {
        const textChunk = this.createContentChunk(finalResult.prefaceContent);
        this.sendSSE(textChunk);
      }
      this.emitFinalChunk();
      this.end();
      return;
    }

    try {
      const parsed: OpenAIStreamChunk = JSON.parse(data);
      this.handleStreamChunk(parsed);
    } catch (e) {
      logger.warn(
        `[${this.processorName}] Failed to parse JSON:`,
        (e as Error).message,
      );
    }
  }

  private handleStreamChunk(chunk: OpenAIStreamChunk): void {
    if (chunk.model) {
      this.state.model = chunk.model;
    }

    if (chunk.usage) {
      this.totalPromptTokens = chunk.usage.prompt_tokens ?? 0;
      this.totalCompletionTokens = chunk.usage.completion_tokens ?? 0;
    }

    if (!chunk.choices || chunk.choices.length === 0) {
      return;
    }

    // The tool call sequence already ended the turn with finish_reason "tool_calls"
    if (this.state.toolCallAlreadySent) {
      return;
    }

    const finishReason = chunk.choices?.[0]?.finish_reason;

    let contentDelta = "";
    for (const choice of chunk.choices ?? []) {
      if (typeof choice.delta?.content === "string") {
        contentDelta += choice.delta.content;
      }
    }

    const detectionResult = contentDelta
      ? this.processToolCallDetection(contentDelta)
      : { handled: false };

    if (detectionResult.handled) {
      if (detectionResult.toolCallChunks) {
        if (detectionResult.prefaceContent) {
          const prefaceChunk = this.createContentChunk(
            detectionResult.prefaceContent,
          );
          this.sendSSE(prefaceChunk);
        }
        for (const tc of detectionResult.toolCallChunks) {
          this.sendSSE(tc);
        }
      }
      return;
    }

    if (detectionResult.prefaceContent !== undefined) {
      const flushedChunk = this.createContentChunk(
        detectionResult.prefaceContent,
      );
      this.sendSSE(flushedChunk);

      if (finishReason) {
        const finishChunk: OpenAIStreamChunk = {
          id: chunk.id || `chatcmpl-${Date.now()}`,
          object: "chat.completion.chunk",
          created: chunk.created || Math.floor(Date.now() / 1000),
          model: chunk.model || this.state.model || "unknown",
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: finishReason,
            },
          ],
        };
        this.sendSSE(finishChunk);
      }
      return;
    }

    this.sendSSE(chunk);
  }

  private emitFinalChunk(): void {
    if (!this.state.includeUsage) {
      logger.debug(
        `[${this.processorName}] include_usage not requested, skipping final usage chunk`,
      );
      return;
    }

    const finalChunk: OpenAIStreamChunk = {
      id: `chatcmpl-${Date.now()}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: this.state.model || "unknown",
      choices: [],
      usage: {
        prompt_tokens: this.totalPromptTokens,
        completion_tokens: this.totalCompletionTokens,
        total_tokens: this.totalPromptTokens + this.totalCompletionTokens,
      },
    };

    logger.debug(`[${this.processorName}] Emitting final usage chunk`);
    this.sendSSE(finalChunk);
  }

  end(): void {
    if (this.isClosed()) {
      return;
    }

    this.markClosed();
    logger.debug(`[${this.processorName}] Stream ended`);

    try {
      this.res.write("data: [DONE]\n\n");
      this.res.end();
    } catch (e) {
      logger.debug(
        `[${this.processorName}] Response already closed:`,
        (e as Error).message,
      );
    }
  }

  close(): void {
    this.end();
  }
}
