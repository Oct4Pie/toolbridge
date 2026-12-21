import { logger } from "../../../logging/index.js";
import { parseSSEDataLine } from "../../../utils/http/index.js";
import {
  BaseStreamProcessor,
  type ToolDetectionState,
  type ToolExtractionResult,
} from "../base/BaseStreamProcessor.js";
import { ToolCallIndexer } from "../components/toolCallIndex.js";

import type { OpenAIStreamChunk } from "../../../types/openai.js";
import type { Response } from "express";

type Choice = OpenAIStreamChunk["choices"][number];

function nativeToolCalls(
  choice: Choice,
): NonNullable<Choice["delta"]["tool_calls"]> | null {
  const toolCalls = choice.delta?.tool_calls;
  return Array.isArray(toolCalls) && toolCalls.length > 0 ? toolCalls : null;
}

export class OpenAISSEStreamProcessor extends BaseStreamProcessor {
  protected readonly processorName = "OpenAI SSE Processor";
  private readonly toolStates = new Map<number, ToolDetectionState>();
  private totalPromptTokens: number = 0;
  private totalCompletionTokens: number = 0;
  private usageChunk: OpenAIStreamChunk | null = null;
  private readonly indexers = new Map<number, ToolCallIndexer>();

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
      for (const [index, state] of this.toolStates) {
        if (!state.toolCallAlreadySent) {
          this.emitExtraction(this.finalizeToolCallDetection(state), index);
        }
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

    if ((chunk as { error?: unknown }).error !== undefined) {
      // OpenRouter reports mid-stream failures this way; pass it on and stop.
      this.sendSSE(chunk);
      this.closeWithoutDone();
      return;
    }

    if (chunk.usage) {
      this.totalPromptTokens = chunk.usage.prompt_tokens ?? 0;
      this.totalCompletionTokens = chunk.usage.completion_tokens ?? 0;
    }

    // Usage-only chunk; emitFinalChunk sends usage if the client asked for it
    if (!chunk.choices || chunk.choices.length === 0) {
      if (chunk.usage) {
        this.usageChunk = chunk;
      }
      return;
    }

    this.indexToolCalls(chunk);

    if (this.state.knownToolNames.length === 0) {
      this.sendSSE(chunk);
      return;
    }

    for (const choice of chunk.choices) {
      this.handleChoice(chunk, choice);
    }
  }

  private indexToolCalls(chunk: OpenAIStreamChunk): void {
    for (const choice of chunk.choices) {
      const calls = choice.delta?.tool_calls;
      if (!Array.isArray(calls)) {
        continue;
      }
      const choiceIndex = choice.index ?? 0;
      const indexer = this.indexers.get(choiceIndex) ?? new ToolCallIndexer();
      this.indexers.set(choiceIndex, indexer);
      for (const call of calls) {
        call.index = indexer.assign(call);
      }
    }
  }

  private closeWithoutDone(): void {
    if (this.isClosed()) {
      return;
    }
    this.markClosed();
    if (!this.res.writableEnded) {
      this.res.end();
    }
  }

  private stateFor(index: number): ToolDetectionState {
    const existing = this.toolStates.get(index);
    if (existing) {
      return existing;
    }
    const state = {
      unifiedBuffer: "",
      partialToolCallState: null,
      toolCallAlreadySent: false,
    };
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
    this.sendSSE({
      ...chunk,
      choices: chunk.choices.map((choice) => ({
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
      })),
    });
  }

  private handleChoice(chunk: OpenAIStreamChunk, choice: Choice): void {
    const index = choice.index ?? 0;
    const state = this.stateFor(index);
    if (state.toolCallAlreadySent) {
      return;
    }
    const content = choice.delta?.content;
    const result =
      typeof content === "string" && content
        ? this.processToolCallDetection(content, state)
        : { handled: false };
    if (result.handled || result.prefaceContent !== undefined) {
      this.emitExtraction(result, index);
      this.forwardNonText(chunk, choice, state);
      return;
    }
    this.sendSSE({ ...chunk, choices: [choice] });
  }

  /**
   * Text detection only rewrites delta.content. Forward what else the chunk
   * carried: native tool_calls and finish_reason.
   */
  private forwardNonText(
    chunk: OpenAIStreamChunk,
    choice: Choice,
    state: ToolDetectionState,
  ): void {
    const index = choice.index ?? 0;
    const finishReason = choice.finish_reason ?? null;
    if (finishReason && !state.toolCallAlreadySent && state.unifiedBuffer) {
      // The choice ends while text is held as a possible tool call.
      this.emitExtraction(this.finalizeToolCallDetection(state), index);
    }
    if (state.toolCallAlreadySent) {
      // A synthesized tool call ended this choice with its own finish_reason.
      return;
    }
    const toolCalls = nativeToolCalls(choice);
    if (!toolCalls && !finishReason) {
      return;
    }
    this.sendSSE({
      ...chunk,
      choices: [
        {
          ...choice,
          index,
          delta: toolCalls ? { tool_calls: toolCalls } : {},
          finish_reason: finishReason,
        },
      ],
    });
  }

  private emitFinalChunk(): void {
    if (!this.state.includeUsage) {
      logger.debug(
        `[${this.processorName}] include_usage not requested, skipping final usage chunk`,
      );
      return;
    }

    if (this.usageChunk) {
      this.sendSSE(this.usageChunk);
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
