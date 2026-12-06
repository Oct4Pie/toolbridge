/**
 * OpenAI SSE Stream Processor
 *
 * Handles streaming responses from OpenAI in SSE (Server-Sent Events) format.
 * - Parses `data: {...JSON...}` lines
 * - Handles `[DONE]` terminator
 * - Forwards delta.content, delta.tool_calls, finish_reason
 * - Emits final usage chunk when stream_options.include_usage was requested
 */

import { logger } from "../../../logging/index.js";
import { parseSSEDataLine } from "../../../utils/http/index.js";
import { BaseStreamProcessor, type ToolDetectionState, type ToolExtractionResult } from "../base/BaseStreamProcessor.js";

import type { OpenAIStreamChunk } from "../../../types/openai.js";
import type { Response } from "express";

type Choice = OpenAIStreamChunk["choices"][number];

export class OpenAISSEStreamProcessor extends BaseStreamProcessor {
  protected readonly processorName = "OpenAI SSE Processor";
  private readonly toolStates = new Map<number, ToolDetectionState>();
  private totalPromptTokens: number = 0;
  private totalCompletionTokens: number = 0;

  constructor(res: Response) {
    super(res);
    this.initializeSSEHeaders();
  }

  processChunk(chunk: Buffer | string): void {
    if (this.isClosed()) { return; }

    const chunkStr = chunk.toString("utf-8");
    this.state.buffer += chunkStr;

    // Process complete lines
    const lines = this.state.buffer.split("\n");
    this.state.buffer = lines[lines.length - 1] ?? "";

    for (let i = 0; i < lines.length - 1; i++) {
      const line = lines[i] ?? "";
      this.processLine(line);
    }
  }

  private processLine(line: string): void {
    if (!line.trim()) { return; }

    const data = parseSSEDataLine(line);
    if (data === null) {
      // Comment or non-data field
      logger.debug(`[${this.processorName}] Ignoring non-data SSE line:`, line.substring(0, 50));
      return;
    }

    if (data === "[DONE]") {
      logger.debug(`[${this.processorName}] Received [DONE]`);
      for (const [index, state] of this.toolStates) {
        if (!state.toolCallAlreadySent) {
          this.emitExtraction(this.finalizeToolCallDetection(state), index);
        }
      }
      this.emitFinalChunk();
      this.end();
      return;
    }

    // Parse JSON chunk
    try {
      const parsed: OpenAIStreamChunk = JSON.parse(data);
      this.handleStreamChunk(parsed);
    } catch (e) {
      logger.warn(`[${this.processorName}] Failed to parse JSON:`, (e as Error).message);
    }
  }

  private handleStreamChunk(chunk: OpenAIStreamChunk): void {
    // Store model for final chunk
    if (chunk.model) {
      this.state.model = chunk.model;
    }

    // Store usage if present (for final emission)
    if (chunk.usage) {
      this.totalPromptTokens = chunk.usage.prompt_tokens ?? 0;
      this.totalCompletionTokens = chunk.usage.completion_tokens ?? 0;
    }

    // Usage-only chunk; emitFinalChunk sends usage if the client asked for it
    if (!chunk.choices || chunk.choices.length === 0) {
      return;
    }

    if (this.state.knownToolNames.length === 0) {
      this.sendSSE(chunk);
      return;
    }

    for (const choice of chunk.choices) {
      this.handleChoice(chunk, choice);
    }
  }

  private stateFor(index: number): ToolDetectionState {
    const existing = this.toolStates.get(index);
    if (existing) { return existing; }
    const state = { unifiedBuffer: "", partialToolCallState: null, toolCallAlreadySent: false };
    this.toolStates.set(index, state);
    return state;
  }

  private emitExtraction(result: ToolExtractionResult, index: number): void {
    if (result.prefaceContent) {
      this.sendForChoice(this.createContentChunk(result.prefaceContent), index);
    }
    for (const chunk of result.toolCallChunks ?? []) {
      this.sendForChoice(chunk, index);
    }
  }

  private sendForChoice(chunk: OpenAIStreamChunk, index: number): void {
    if (index === 0) {
      this.sendSSE(chunk);
      return;
    }
    this.sendSSE({ ...chunk, choices: chunk.choices.map((choice) => ({
      ...choice,
      index,
      delta: {
        ...choice.delta,
        ...(choice.delta.tool_calls && {
          tool_calls: choice.delta.tool_calls.map((call) => ({
            ...call,
            ...(call.id && { id: `${call.id}_choice${index}` }),
          })),
        }),
      },
    })) });
  }

  private handleChoice(chunk: OpenAIStreamChunk, choice: Choice): void {
    const index = choice.index ?? 0;
    const state = this.stateFor(index);
    if (state.toolCallAlreadySent) { return; }
    const content = choice.delta?.content;
    const result = typeof content === "string" && content
      ? this.processToolCallDetection(content, state)
      : { handled: false };
    if (result.handled) {
      this.emitExtraction(result, index);
      return;
    }
    if (result.prefaceContent !== undefined) {
      this.emitExtraction(result, index);
      if (choice.finish_reason) {
        this.sendSSE({ ...chunk, choices: [{ ...choice, index, delta: {} }] });
      }
      return;
    }
    this.sendSSE({ ...chunk, choices: [choice] });
  }

  private emitFinalChunk(): void {
    if (!this.state.includeUsage) {
      logger.debug(`[${this.processorName}] include_usage not requested, skipping final usage chunk`);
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
    if (this.isClosed()) { return; }

    this.markClosed();
    logger.debug(`[${this.processorName}] Stream ended`);

    try {
      this.res.write("data: [DONE]\n\n");
      this.res.end();
    } catch (e) {
      logger.debug(`[${this.processorName}] Response already closed:`, (e as Error).message);
    }
  }

  close(): void {
    this.end();
  }
}
