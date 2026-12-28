import { logger } from "../../logging/index.js";
import { CallDetector, type Detected } from "../../parsers/callDetector.js";
import { toolSchemasOf } from "../../parsers/xml/index.js";
import { OpenAIConverter } from "../../translation/converters/openai-simple.js";
import { translateChunk } from "../../translation/index.js";
import { createConversionContext } from "../../translation/utils/contextFactory.js";
import { extractToolNames } from "../../translation/utils/formatUtils.js";
import { formatToProvider } from "../../translation/utils/providerMapping.js";
import {
  extractErrorMessage,
  handleStreamingBackendError,
} from "../../utils/http/errorResponseHandler.js";
import { formatSSEChunk, parseSSEDataLine } from "../../utils/http/index.js";
import { noteReply } from "../../utils/http/requestLog.js";
import { FORMAT_OLLAMA, FORMAT_OPENAI } from "../formatDetector.js";

import { CUT_OFF, SSE_KEEP_ALIVE } from "./base/BaseStreamProcessor.js";
import { BufferManager } from "./components/BufferManager.js";
import {
  ollamaDoneChunk,
  ollamaTextChunk,
  ollamaToolCallChunk,
  toOllamaShape,
} from "./components/ollamaChunks.js";
import {
  createToolCallFinishChunk,
  createToolCallStreamChunks,
} from "./components/toolCallChunks.js";
import { ToolCallIndexer } from "./components/toolCallIndex.js";

import type {
  ConversionContext,
  LLMProvider,
} from "../../translation/types/index.js";
import type {
  RequestFormat,
  OpenAITool,
  StreamProcessor,
  ExtractedToolCall,
  OpenAIStreamChunk,
  OpenAIResponse,
  OllamaStreamChunkFields,
  OllamaEndpoint,
} from "../../types/index.js";
import type { Response } from "express";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// OpenRouter sends {"error": {...}} mid-stream, Ollama sends {"error": "..."}.
function upstreamError(chunk: unknown): string | undefined {
  if (!isRecord(chunk) || !chunk["error"]) {
    return undefined;
  }
  const error = chunk["error"];
  if (typeof error === "string") {
    return error;
  }
  return isRecord(error) && typeof error["message"] === "string"
    ? error["message"]
    : JSON.stringify(error);
}

function ollamaUsageChunk(
  source: unknown,
  model: string | null,
): OpenAIStreamChunk {
  const record = isRecord(source) ? source : {};
  const prompt =
    typeof record["prompt_eval_count"] === "number"
      ? record["prompt_eval_count"]
      : 0;
  const completion =
    typeof record["eval_count"] === "number" ? record["eval_count"] : 0;
  return {
    id: `chatcmpl-${Date.now()}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: model ?? "unknown-model",
    choices: [],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
    },
  };
}

function hasOllamaPayload(chunk: Record<string, unknown>): boolean {
  const message = isRecord(chunk["message"]) ? chunk["message"] : {};
  return [
    message["content"],
    message["thinking"],
    message["tool_calls"],
    chunk["response"],
    chunk["thinking"],
    chunk["tool_calls"],
  ].some(Boolean);
}

export class FormatConvertingStreamProcessor implements StreamProcessor {
  public res: Response;
  private readonly sourceFormat: RequestFormat;
  private readonly targetFormat: RequestFormat;
  private readonly ollamaEndpoint: OllamaEndpoint;
  private ollamaFinalStats: Record<string, unknown> = {};
  private readonly mainBuffer: BufferManager;
  private streamClosed: boolean = false;
  private doneSent: boolean = false;
  private sourceDoneSeen: boolean = false;
  private callsForwarded: number = 0;
  private readonly toolIndexer = new ToolCallIndexer();
  private detector: CallDetector = new CallDetector([]);
  private nativeCallsSeen: boolean = false;
  private knownToolNames: string[] = [];
  private model: string | null = null;
  // Incomplete trailing SSE line from the previous chunk
  private sseLineRemainder: string = "";
  private readonly sourceProvider: LLMProvider;
  private readonly targetProvider: LLMProvider;
  private translationContext: ConversionContext;
  private conversionQueue: Promise<void>;
  private readonly nativeToolCalls = new Map<
    number,
    ExtractedToolCall & { arguments: string }
  >();
  private readonly openaiConverter: OpenAIConverter = new OpenAIConverter();

  constructor(
    res: Response,
    sourceFormat: RequestFormat,
    targetFormat: RequestFormat,
    options?: {
      ollamaEndpoint?: OllamaEndpoint;
    },
  ) {
    this.res = res;
    this.sourceFormat = sourceFormat;
    this.targetFormat = targetFormat;
    this.ollamaEndpoint = options?.ollamaEndpoint ?? "chat";
    this.mainBuffer = new BufferManager("MainStreamBuffer");
    this.streamClosed = false;
    this.knownToolNames = [];
    this.model = null;
    this.sourceProvider = formatToProvider(sourceFormat);
    this.targetProvider = formatToProvider(targetFormat);
    this.translationContext = createConversionContext(
      this.sourceProvider,
      this.targetProvider,
    );
    this.conversionQueue = Promise.resolve();

    logger.debug(
      `[STREAM PROCESSOR] Initialized FormatConvertingStreamProcessor (${sourceFormat} -> ${targetFormat})`,
    );

    const contentType =
      targetFormat === FORMAT_OPENAI
        ? "text/event-stream"
        : "application/x-ndjson";
    this.res.setHeader("Content-Type", contentType);
    this.res.setHeader("Cache-Control", "no-cache");
    this.res.setHeader("Connection", "keep-alive");
  }

  private writeOllamaChunk(chunk: unknown): void {
    noteReply(this.res, chunk);
    this.res.write(`${JSON.stringify(chunk)}\n`);
  }

  private collectNativeToolCalls(deltas: unknown[]): void {
    for (const delta of deltas) {
      if (!delta || typeof delta !== "object") {
        continue;
      }
      const record = delta as {
        index?: unknown;
        id?: unknown;
        function?: { name?: unknown; arguments?: unknown };
      };
      const index = this.toolIndexer.assign(record);
      const entry = this.nativeToolCalls.get(index) ?? {
        name: "",
        arguments: "",
      };
      if (!entry.name && typeof record.function?.name === "string") {
        entry.name = record.function.name;
      }
      if (typeof record.function?.arguments === "string") {
        entry.arguments += record.function.arguments;
      }
      this.nativeToolCalls.set(index, entry);
    }
  }

  private flushNativeToolCalls(): void {
    const calls = [...this.nativeToolCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, call]) => call)
      .filter((call) => call.name !== "");
    this.nativeToolCalls.clear();
    if (calls.length === 0 || this.detector.hasCalls) {
      return;
    }
    this.processBuffer();
    const chunk = ollamaToolCallChunk(
      this.ollamaEndpoint,
      this.model ?? "unknown-model",
      calls,
    );
    this.enqueueWrite(() => this.writeOllamaChunk(chunk));
  }

  keepAlive(): void {
    if (this.streamClosed) {
      return;
    }
    const model = this.model ?? "unknown-model";
    this.enqueueWrite(() => {
      if (this.targetFormat === FORMAT_OPENAI) {
        this.res.write(SSE_KEEP_ALIVE);
      } else {
        this.writeOllamaChunk(ollamaTextChunk(this.ollamaEndpoint, model, ""));
      }
    });
  }

  private writeOllamaDone(): void {
    this.writeOllamaChunk(
      ollamaDoneChunk(
        this.ollamaEndpoint,
        this.model ?? "unknown-model",
        this.ollamaFinalStats,
      ),
    );

    this.doneSent = true;
  }
  setTools(tools?: OpenAITool[]): void {
    this.knownToolNames = extractToolNames(tools ?? []);
    const toolSchemas = toolSchemasOf(tools ?? []);
    this.detector = new CallDetector(this.knownToolNames, toolSchemas);
    logger.debug(
      `[STREAM PROCESSOR] FormatConverter known tool names set (${this.knownToolNames.length}):`,
      this.knownToolNames,
    );
    this.translationContext.knownToolNames = this.knownToolNames;
    this.translationContext.toolSchemas = toolSchemas;
    this.translationContext.enableXMLToolParsing =
      this.knownToolNames.length > 0;
  }

  limitCalls(maxCalls: number): void {
    this.detector.maxCalls = maxCalls;
  }

  processChunk(chunk: Buffer | string): void {
    if (this.streamClosed) {
      return;
    }

    const chunkStr = chunk.toString();
    logger.debug(
      `[FC DEBUG] processChunk: source=${this.sourceFormat}, target=${this.targetFormat}, chunk="${chunkStr.substring(0, 100)}"`,
    );
    logger.debug(
      `[STREAM PROCESSOR] FormatConverter processing chunk (${chunkStr.length} bytes)`,
    );

    if (
      this.sourceFormat === FORMAT_OPENAI &&
      this.targetFormat === FORMAT_OLLAMA
    ) {
      const parts = (this.sseLineRemainder + chunkStr).split("\n");
      this.sseLineRemainder = parts.pop() ?? "";
      const lines = parts.filter((line) => line.trim() !== "");
      for (const line of lines) {
        const data = parseSSEDataLine(line);
        if (data !== null) {
          if (data === "[DONE]") {
            this.sseLineRemainder = "";
            this.sourceDoneSeen = true;
            this.end();
            return;
          }

          try {
            const parsedChunk = JSON.parse(data) as OpenAIStreamChunk;
            if (upstreamError(parsedChunk) !== undefined) {
              this.sendUpstreamError(upstreamError(parsedChunk) ?? "");
              return;
            }
            if (parsedChunk.model) {
              this.model = parsedChunk.model;
            }

            const choice = parsedChunk.choices[0];
            const toolCallDeltas = choice?.delta?.tool_calls;
            if (Array.isArray(toolCallDeltas) && toolCallDeltas.length > 0) {
              this.collectNativeToolCalls(toolCallDeltas);
              if (!choice?.delta?.content && !choice?.finish_reason) {
                continue;
              }
            }
            if (choice?.finish_reason) {
              // Not every backend sends [DONE].
              this.sourceDoneSeen = true;
              this.flushNativeToolCalls();
            }

            const content = choice?.delta?.content;
            if (!content) {
              this.mainBuffer.append(line + "\n\n");
              continue;
            }
            const found = this.detector.add(content);
            const delta = { ...choice.delta, content: found.text };
            const textChunk = {
              ...parsedChunk,
              choices: [{ ...choice, delta }],
            };
            this.mainBuffer.append(`data: ${JSON.stringify(textChunk)}\n\n`);
            this.sendCallsToOllama(found);
          } catch (error: unknown) {
            const errorMessage = extractErrorMessage(error);
            logger.error(
              "[STREAM PROCESSOR] FC: Error parsing OpenAI SSE chunk data:",
              errorMessage,
            );
            logger.debug(
              "[STREAM PROCESSOR] FC: Unparseable chunk data:",
              data,
            );

            this.mainBuffer.append(line + "\n\n");
          }
        } else if (line.trim()) {
          logger.debug(
            "[STREAM PROCESSOR] FC: Received non-SSE line from OpenAI source:",
            line,
          );
          this.mainBuffer.append(line + "\n\n");
        }
      }

      this.processBuffer();
      return;
    }

    this.mainBuffer.append(chunkStr);
    this.processBuffer();
  }

  private sendCallsToOllama({ calls, firstIndex }: Detected): void {
    if (calls.length === 0) {
      return;
    }
    this.processBuffer();
    const chunk = ollamaToolCallChunk(
      this.ollamaEndpoint,
      this.model ?? "unknown-model",
      calls,
      firstIndex,
    );
    this.enqueueWrite(() => this.writeOllamaChunk(chunk));
  }

  private enqueueConversion(
    task: () => void | Promise<void>,
    piece: string,
  ): void {
    this.conversionQueue = this.conversionQueue
      .then(() => task())
      .catch((error) => {
        this.handleConversionError(error, piece);
      });
  }

  async flushWrites(): Promise<void> {
    await this.conversionQueue;
  }

  private enqueueWrite(write: () => void): void {
    this.enqueueConversion(() => {
      if (!this.res.writableEnded) {
        write();
      }
    }, "");
  }

  private enqueueSSEChunks(chunks: unknown[]): void {
    chunks.forEach((chunk) => noteReply(this.res, chunk));
    const payload = chunks
      .map((c) => formatSSEChunk(c as OpenAIStreamChunk))
      .join("");
    if (payload) {
      this.enqueueWrite(() => this.res.write(payload));
    }
  }

  private enqueueDone(): void {
    if (this.doneSent) {
      return;
    }
    this.doneSent = true;
    this.enqueueWrite(() => {
      if (this.targetFormat === FORMAT_OPENAI) {
        this.res.write("data: [DONE]\n\n");
      } else {
        this.writeOllamaDone();
      }
    });
  }

  private async convertAndSendChunk(sourceChunk: unknown): Promise<void> {
    const convertedChunk = await translateChunk(
      sourceChunk,
      this.sourceProvider,
      this.targetProvider,
      this.translationContext,
    );

    if (convertedChunk === null) {
      return;
    }

    this.forwardChunkDirectly(convertedChunk);
  }

  private forwardChunkDirectly(chunk: unknown): void {
    if (this.res.writableEnded) {
      return;
    }
    if (this.targetFormat === FORMAT_OPENAI) {
      this.numberCalls(chunk as OpenAIStreamChunk);
      noteReply(this.res, chunk);
      this.res.write(formatSSEChunk(chunk as OpenAIStreamChunk));
      return;
    }
    const shaped = toOllamaShape(
      this.ollamaEndpoint,
      chunk as Record<string, unknown>,
    );
    const { eval_count, prompt_eval_count, done_reason } = shaped;
    this.ollamaFinalStats = {
      ...this.ollamaFinalStats,
      ...(eval_count !== undefined ? { eval_count } : {}),
      ...(prompt_eval_count !== undefined ? { prompt_eval_count } : {}),
      ...(done_reason !== undefined ? { done_reason } : {}),
    };
    if (!hasOllamaPayload(shaped)) {
      return;
    }
    shaped["done"] = false;
    delete shaped["done_reason"];
    this.writeOllamaChunk(shaped);
  }

  // Ollama sends every call whole, usually in a chunk of its own, and ends with
  // a separate done line. OpenAI clients join the pieces that share an index.
  private numberCalls(chunk: OpenAIStreamChunk): void {
    for (const choice of chunk.choices ?? []) {
      for (const call of choice.delta.tool_calls ?? []) {
        call.index = this.callsForwarded++;
      }
      if (choice.finish_reason === "stop" && this.callsForwarded > 0) {
        choice.finish_reason = "tool_calls";
      }
    }
  }

  private handleConversionError(error: unknown, piece: string): void {
    const errorMessage = extractErrorMessage(error);
    logger.error(
      `[STREAM PROCESSOR] Error processing/converting chunk (${this.sourceFormat} -> ${this.targetFormat}):`,
      errorMessage,
    );
    logger.debug("[STREAM PROCESSOR] Failed Chunk Data:", piece);
    this.sendErrorToClient(`Error processing stream chunk: ${errorMessage}`);
  }

  private chunkHasNativeToolCalls(chunk: unknown): boolean {
    if (chunk === null || typeof chunk !== "object") {
      return false;
    }

    const record = chunk as Record<string, unknown>;
    const directToolCalls = record["tool_calls"];
    if (Array.isArray(directToolCalls) && directToolCalls.length > 0) {
      return true;
    }

    const messageValue = record["message"];
    if (messageValue && typeof messageValue === "object") {
      const messageRecord = messageValue as Record<string, unknown>;
      const messageToolCalls = messageRecord["tool_calls"];
      if (Array.isArray(messageToolCalls) && messageToolCalls.length > 0) {
        return true;
      }
    }

    return false;
  }

  private sendTextToOpenAI(text: string): void {
    if (text) {
      const model = this.model ?? "unknown-model";
      this.enqueueSSEChunks([
        this.openaiConverter.createStreamChunk(null, model, text, null),
      ]);
    }
  }

  private sendToOpenAI({ text, calls, firstIndex }: Detected): void {
    this.sendTextToOpenAI(text);
    const model = this.model ?? "unknown-model";
    this.enqueueSSEChunks(createToolCallStreamChunks(calls, model, firstIndex));
  }

  private forwardThinkingToOpenAI(chunk: OllamaStreamChunkFields): boolean {
    const thinking =
      chunk.message?.thinking ?? (chunk as { thinking?: unknown }).thinking;
    if (typeof thinking !== "string" || thinking === "") {
      return false;
    }
    const reasoningChunk = this.openaiConverter.createStreamChunk(
      null,
      this.model ?? "unknown-model",
      null,
      null,
    );
    const delta = reasoningChunk.choices[0]?.delta as
      Record<string, unknown> | undefined;
    if (delta) {
      delete delta["content"];
      delta["reasoning_content"] = thinking;
    }
    this.enqueueSSEChunks([reasoningChunk]);
    return true;
  }

  private handleOllamaToOpenAIToolCalls(
    ollamaChunk: OllamaStreamChunkFields,
  ): boolean {
    // Ollama can send a call that it finds in the text as a native one too.
    if (!this.detector.hasCalls && this.chunkHasNativeToolCalls(ollamaChunk)) {
      logger.debug(
        "[STREAM PROCESSOR] FC: Detected native Ollama tool_calls; routing through translation layer",
      );
      this.sendTextToOpenAI(this.detector.release());
      this.nativeCallsSeen = true;
      return false;
    }

    if (this.nativeCallsSeen && !this.detector.hasCalls) {
      logger.debug(
        "[STREAM PROCESSOR] FC: Tool call already sent, bypassing further accumulation",
      );
      return false;
    }

    const thinkingSent =
      !this.detector.hasCalls && this.forwardThinkingToOpenAI(ollamaChunk);
    const responseContent =
      (typeof ollamaChunk.response === "string" ? ollamaChunk.response : "") ||
      (typeof ollamaChunk.message?.content === "string"
        ? ollamaChunk.message.content
        : "") ||
      (ollamaChunk.choices?.[0]?.delta?.content ?? "") ||
      "";

    if (!responseContent) {
      return (
        (thinkingSent || this.detector.hasCalls) && ollamaChunk.done !== true
      );
    }

    logger.debug(
      `[STREAM PROCESSOR] FC: Got content: "${responseContent.substring(0, 50)}..." (${responseContent.length} chars)`,
    );

    this.sendToOpenAI(this.detector.add(responseContent));
    return !this.detector.hasCalls || ollamaChunk.done !== true;
  }

  private processOpenAISourcePiece(piece: string): unknown | null {
    const parsedPiece = parseSSEDataLine(piece);
    if (parsedPiece === null) {
      logger.debug(
        "[STREAM PROCESSOR] Ignoring non-data line from OpenAI source:",
        piece,
      );
      return null;
    }

    if (parsedPiece === "[DONE]") {
      logger.debug(
        "[STREAM PROCESSOR] Detected [DONE] signal from OpenAI source.",
      );

      this.doneSent = true;
      return null;
    }

    const sourceJson = JSON.parse(parsedPiece);
    if (
      typeof sourceJson === "object" &&
      sourceJson !== null &&
      "model" in sourceJson &&
      sourceJson.model
    ) {
      this.model = sourceJson.model as string;
    }
    return sourceJson;
  }

  private processOllamaSourcePiece(piece: string): {
    shouldContinue: boolean;
    sourceJson?: unknown;
  } {
    const sourceJson = JSON.parse(piece);
    const errorMessage = upstreamError(sourceJson);
    if (errorMessage !== undefined) {
      this.sendUpstreamError(errorMessage);
      return { shouldContinue: true };
    }
    if (isRecord(sourceJson) && sourceJson["done"] === true) {
      this.sourceDoneSeen = true;
    }
    if (
      typeof sourceJson === "object" &&
      sourceJson !== null &&
      "model" in sourceJson &&
      sourceJson.model
    ) {
      this.model = sourceJson.model as string;
    }

    logger.debug(
      `[STREAM PROCESSOR] FC: Checking accumulation conditions: source=${this.sourceFormat}, target=${this.targetFormat}, tools=${this.knownToolNames.length}`,
    );

    if (
      this.sourceFormat === FORMAT_OLLAMA &&
      this.targetFormat === FORMAT_OPENAI &&
      this.knownToolNames.length > 0
    ) {
      const ollamaChunk = sourceJson as OllamaStreamChunkFields;
      const shouldContinue = this.handleOllamaToOpenAIToolCalls(ollamaChunk);
      if (shouldContinue) {
        return { shouldContinue: true };
      }
    }

    const isDone =
      typeof sourceJson === "object" &&
      sourceJson !== null &&
      "done" in sourceJson &&
      sourceJson.done === true;

    if (isDone) {
      logger.debug(
        "[STREAM PROCESSOR] Detected 'done: true' from Ollama source.",
      );

      if (this.targetFormat === FORMAT_OPENAI) {
        this.sendToOpenAI(this.detector.finish());
        const chunkPayload = sourceJson as
          OpenAIResponse | OllamaStreamChunkFields;
        if (!this.detector.hasCalls) {
          this.enqueueConversion(
            () => this.convertAndSendChunk(chunkPayload),
            piece,
          );
        } else {
          this.enqueueSSEChunks([
            createToolCallFinishChunk(this.model ?? "unknown-model"),
            ollamaUsageChunk(sourceJson, this.model),
          ]);
        }
        this.enqueueDone();
        return { shouldContinue: true };
      } else {
        this.doneSent = true;
        this.enqueueWrite(() => this.writeOllamaChunk(sourceJson));
        logger.debug(
          "[STREAM PROCESSOR] FC: Forwarded backend done signal to Ollama client",
        );
        return { shouldContinue: true };
      }
    }

    return { shouldContinue: false, sourceJson };
  }

  private processBuffer(): void {
    let boundary;
    const separator = this.sourceFormat === FORMAT_OPENAI ? "\n\n" : "\n";
    let bufferContent = this.mainBuffer.getContent();

    while ((boundary = bufferContent.indexOf(separator)) !== -1) {
      const piece = bufferContent.substring(0, boundary);
      bufferContent = bufferContent.substring(boundary + separator.length);
      this.mainBuffer.setContent(bufferContent);

      if (piece.trim() === "") {
        continue;
      }
      if (this.streamClosed) {
        return;
      }

      try {
        let sourceJson: unknown;

        if (this.sourceFormat === FORMAT_OPENAI) {
          sourceJson = this.processOpenAISourcePiece(piece);
          if (sourceJson === null) {
            continue;
          }
        } else {
          const result = this.processOllamaSourcePiece(piece);
          if (result.shouldContinue) {
            continue;
          }
          sourceJson = result.sourceJson;
        }

        const chunkPayload = sourceJson as
          OpenAIResponse | OllamaStreamChunkFields;
        this.enqueueConversion(
          () => this.convertAndSendChunk(chunkPayload),
          piece,
        );
      } catch (error: unknown) {
        // After what is still being written.
        this.enqueueConversion(() => Promise.reject(error), piece);
      }
    }
  }

  stopEarly(): boolean {
    if (!this.detector.stopped || this.sourceDoneSeen || this.streamClosed) {
      return false;
    }
    if (this.targetFormat === FORMAT_OPENAI) {
      this.enqueueSSEChunks([
        createToolCallFinishChunk(this.model ?? "unknown-model"),
      ]);
    }
    this.sseLineRemainder = "";
    this.mainBuffer.setContent("");
    this.sourceDoneSeen = true;
    this.end();
    return true;
  }

  end(): void {
    if (this.streamClosed) {
      return;
    }

    if (this.sseLineRemainder.trim() !== "") {
      const tail = this.sseLineRemainder;
      this.sseLineRemainder = "";
      this.processChunk(`${tail}\n`);
      if (this.streamClosed) {
        return;
      }
    }
    logger.debug(
      `[STREAM PROCESSOR] Backend stream ended (${this.sourceFormat}). Processing remaining buffer.`,
    );
    if (this.sourceFormat === FORMAT_OLLAMA && !this.sourceDoneSeen) {
      this.flushMainBufferLines();
    }
    if (!this.sourceDoneSeen) {
      this.sendUpstreamError(CUT_OFF);
      return;
    }

    if (this.mainBuffer.hasContent()) {
      logger.debug(
        "[STREAM PROCESSOR] Processing final buffer content:",
        this.mainBuffer.getContent(),
      );
      const finalSeparator =
        this.sourceFormat === FORMAT_OPENAI ? "\n\n" : "\n";
      this.mainBuffer.append(finalSeparator);
      this.processBuffer();
    }

    const found = this.detector.finish();
    if (this.targetFormat === FORMAT_OPENAI) {
      this.sendToOpenAI(found);
    } else {
      this.sendTextToOllama(found.text);
      this.sendCallsToOllama(found);
    }
    this.flushNativeToolCalls();

    logger.debug("[STREAM PROCESSOR] Finalizing client stream.");
    if (!this.res.writableEnded) {
      this.enqueueDone();
      void this.conversionQueue.finally(() => {
        if (!this.res.writableEnded) {
          this.res.end();
        }
      });
    }
    this.streamClosed = true;
  }

  private sendTextToOllama(text: string): void {
    if (text) {
      const model = this.model ?? "unknown-model";
      const chunk = this.openaiConverter.createStreamChunk(
        null,
        model,
        text,
        null,
      );
      this.enqueueConversion(() => this.convertAndSendChunk(chunk), text);
    }
  }

  private flushMainBufferLines(): void {
    if (this.mainBuffer.hasContent()) {
      this.mainBuffer.append("\n");
      this.processBuffer();
    }
  }

  private sendUpstreamError(message: string): void {
    if (this.streamClosed) {
      return;
    }
    logger.error(`[STREAM PROCESSOR] Upstream stream error: ${message}`);
    this.streamClosed = true;
    this.doneSent = true;
    // A call that is cut off isn't run: its arguments aren't all there.
    const text = this.detector.release();
    if (this.targetFormat === FORMAT_OPENAI) {
      this.sendTextToOpenAI(text);
    } else {
      this.sendTextToOllama(text);
    }
    this.enqueueWrite(() => this.writeErrorAndEnd(message));
  }

  private writeErrorAndEnd(message: string): void {
    noteReply(this.res, { error: message });
    const payload =
      this.targetFormat === FORMAT_OPENAI
        ? `data: ${JSON.stringify({
            error: { message, type: "upstream_error", param: null, code: null },
          })}\n\n`
        : `${JSON.stringify({ error: message })}\n`;
    this.res.write(payload);
    this.res.end();
  }

  private sendErrorToClient(errorMessage: string): void {
    this.streamClosed = true;
    if (this.res.headersSent && !this.res.writableEnded) {
      this.writeErrorAndEnd(errorMessage);
      return;
    }
    handleStreamingBackendError(
      this.res,
      new Error(errorMessage),
      "FORMAT CONVERTING STREAM PROCESSOR",
      `Stream error: ${errorMessage}`,
    );
  }

  closeStream(message: string | null = null): void {
    if (!this.streamClosed) {
      if (message) {
        logger.debug(`[STREAM PROCESSOR] Closing stream: ${message}`);
      }
      if (!this.res.writableEnded) {
        this.res.end();
      }
      this.streamClosed = true;
    }
  }

  closeStreamWithError(errorMessage: string): void {
    if (this.sourceDoneSeen) {
      this.end();
    } else if (this.res.headersSent) {
      this.sendUpstreamError(errorMessage);
    } else {
      this.sendErrorToClient(errorMessage);
    }
  }

  handleDone(): void {
    this.end();
  }
}
