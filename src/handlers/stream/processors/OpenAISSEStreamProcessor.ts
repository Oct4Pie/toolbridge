import { logger } from "../../../logging/index.js";
import { parseSSEDataLine } from "../../../utils/http/index.js";
import { noteReply } from "../../../utils/http/requestLog.js";
import { BaseStreamProcessor, CUT_OFF } from "../base/BaseStreamProcessor.js";
import {
  createToolCallFinishChunk,
  createToolCallStreamChunks,
} from "../components/toolCallChunks.js";
import { ToolCallIndexer } from "../components/toolCallIndex.js";

import type { OpenAIStreamChunk } from "../../../types/openai.js";
import type { CallDetector, Detected } from "../components/callDetector.js";
import type { Response } from "express";

type Choice = OpenAIStreamChunk["choices"][number];

/** Where backends put the model's thinking. */
const THINKING_FIELDS = new Set([
  "reasoning_content",
  "reasoning",
  "reasoning_details",
]);

interface ChoiceState {
  detector: CallDetector;
  finished: boolean;
}

function nativeToolCalls(
  choice: Choice,
): NonNullable<Choice["delta"]["tool_calls"]> | null {
  const toolCalls = choice.delta?.tool_calls;
  return Array.isArray(toolCalls) && toolCalls.length > 0 ? toolCalls : null;
}

export class OpenAISSEStreamProcessor extends BaseStreamProcessor {
  protected readonly processorName = "OpenAI SSE Processor";
  private readonly choiceStates = new Map<number, ChoiceState>();
  /** Whether each choice of the reply has got its finish reason. */
  private readonly finishSeen = new Map<number, boolean>();
  private doneSeen = false;
  private totalPromptTokens: number = 0;
  private totalCompletionTokens: number = 0;
  private maxCalls = Infinity;
  private usageChunk: OpenAIStreamChunk | null = null;
  private readonly indexers = new Map<number, ToolCallIndexer>();

  constructor(
    res: Response,
    private readonly choiceCount = 1,
  ) {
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
      this.doneSeen = true;
      this.finishChoices();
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

    if ((chunk as { error?: unknown }).error) {
      // OpenRouter reports mid-stream failures this way; pass it on and stop.
      this.closeWithError(chunk);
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

    for (const choice of chunk.choices) {
      const index = choice.index ?? 0;
      const seen = this.finishSeen.get(index) ?? false;
      this.finishSeen.set(index, seen || Boolean(choice.finish_reason));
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

  /** Not every backend sends [DONE]. */
  private isComplete(): boolean {
    const finishes = [...this.finishSeen.values()];
    return this.doneSeen || (finishes.length > 0 && finishes.every(Boolean));
  }

  protected fail(message: string): void {
    if (this.isClosed()) {
      return;
    }
    if (this.isComplete()) {
      this.end();
      return;
    }
    logger.error(`[${this.processorName}] Upstream stream error: ${message}`);
    this.closeWithError({
      error: { message, type: "upstream_error", param: null, code: null },
    });
  }

  private closeWithError(chunk: unknown): void {
    for (const [index, { detector }] of this.choiceStates) {
      // A call that is cut off isn't run: its arguments aren't all there.
      this.send({ text: detector.release(), calls: [], firstIndex: 0 }, index);
    }
    if (this.isClosed()) {
      return;
    }
    this.markClosed();
    noteReply(this.res, chunk);
    try {
      this.res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      this.res.end();
    } catch (e) {
      logger.debug(
        `[${this.processorName}] Response already closed:`,
        (e as Error).message,
      );
    }
  }

  limitCalls(maxCalls: number): void {
    this.maxCalls = maxCalls;
  }

  protected override createDetector(): CallDetector {
    const detector = super.createDetector();
    detector.maxCalls = this.maxCalls;
    return detector;
  }

  private stateFor(index: number): ChoiceState {
    const state = this.choiceStates.get(index) ?? {
      detector: this.createDetector(),
      finished: false,
    };
    this.choiceStates.set(index, state);
    return state;
  }

  private send({ text, calls, firstIndex }: Detected, index: number): void {
    if (text) {
      this.sendForChoice(this.createContentChunk(text), index);
    }
    const model = this.state.model || "unknown";
    for (const chunk of createToolCallStreamChunks(calls, model, firstIndex)) {
      this.sendForChoice(chunk, index);
    }
  }

  /** Sends what is held back, and the finish reason of a reply with calls. */
  private finishChoice(state: ChoiceState, index: number): void {
    if (state.finished) {
      return;
    }
    this.send(state.detector.finish(), index);
    if (state.detector.hasCalls) {
      state.finished = true;
      this.sendForChoice(
        createToolCallFinishChunk(this.state.model || "unknown"),
        index,
      );
    }
  }

  private finishChoices(): void {
    for (const [index, state] of this.choiceStates) {
      this.finishChoice(state, index);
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

  /** One chunk can have the end of the thinking and the start of the text. */
  private sendThinking(chunk: OpenAIStreamChunk, choice: Choice): void {
    const delta = Object.fromEntries(
      Object.entries(choice.delta ?? {}).filter(
        ([name, value]) =>
          THINKING_FIELDS.has(name) && String(value ?? "") !== "",
      ),
    );
    if (Object.keys(delta).length > 0) {
      const thinking = { ...choice, delta, finish_reason: null };
      this.sendSSE({ ...chunk, choices: [thinking] });
    }
  }

  private handleChoice(chunk: OpenAIStreamChunk, choice: Choice): void {
    const index = choice.index ?? 0;
    const state = this.stateFor(index);
    const { detector } = state;
    if (state.finished) {
      return;
    }
    const content = choice.delta?.content;
    const hasText = typeof content === "string" && content !== "";
    if (hasText) {
      if (!detector.hasCalls) {
        this.sendThinking(chunk, choice);
      }
      this.send(detector.add(content), index);
    }
    if (choice.finish_reason) {
      this.finishChoice(state, index);
    }
    if (detector.hasCalls) {
      return;
    }
    if (!hasText) {
      this.sendSSE({ ...chunk, choices: [choice] });
      return;
    }
    // The text went through the detector. Pass on what else the chunk has.
    const toolCalls = nativeToolCalls(choice);
    const finishReason = choice.finish_reason ?? null;
    if (toolCalls || finishReason) {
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

  stopEarly(): boolean {
    const choices = [...this.choiceStates];
    if (
      this.isClosed() ||
      this.isComplete() ||
      choices.length < this.choiceCount ||
      !choices.every(
        ([index, { detector }]) =>
          detector.stopped || this.finishSeen.get(index),
      )
    ) {
      return false;
    }
    this.state.buffer = "";
    this.doneSeen = true;
    this.end();
    return true;
  }

  end(): void {
    const tail = this.state.buffer;
    this.state.buffer = "";
    if (!this.isClosed()) {
      this.processLine(tail);
    }
    if (this.isClosed()) {
      return;
    }
    if (!this.isComplete()) {
      this.fail(CUT_OFF);
      return;
    }

    this.finishChoices();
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
