import { config } from "../../config.js";
import { logger } from "../../logging/index.js";
import { attemptPartialToolCallExtraction, extractToolCallsUnified } from "../../parsers/xml/index.js";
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
import { FORMAT_OLLAMA, FORMAT_OPENAI } from "../formatDetector.js";

import { BufferManager } from "./components/BufferManager.js";
import { ollamaDoneChunk, ollamaTextChunk, ollamaToolCallChunk, toOllamaShape } from "./components/ollamaChunks.js";
import { createToolCallStreamChunks, extractedCalls } from "./components/toolCallChunks.js";

import type { ConversionContext, LLMProvider } from "../../translation/types/index.js";
import type {
  RequestFormat,
  OpenAITool,
  StreamProcessor,
  ExtractedToolCall,
  OpenAIStreamChunk,
  OpenAIResponse,
  OllamaStreamChunkFields,
  PartialExtractionResult,
  PartialToolCallState,
  OllamaEndpoint,
} from "../../types/index.js";
import type { Response } from "express";

/**
 * FormatConvertingStreamProcessor
 *
 * all chunk conversions through the TranslationEngine's public API (translateChunk).
 *
 * Architecture:
 * - Uses translateChunk() from translation layer instead of direct converter access
 * - The translation engine handles: source → generic → target conversion
 * - All conversion logic, error handling, and context management centralized
 * - No direct converter instantiation or method calls
 *
 * This approach ensures:
 * 1. All format conversions route through the translation layer
 * 2. Clean separation between HTTP streaming and translation concerns (Principle #2)
 * 3. No duplication of conversion logic
 * 4. Explicit contract with TranslationEngine (Principle #4)
 *
 * Historical Context:
 * Previously violated by directly calling converter.chunkToGeneric() and
 * converter.chunkFromGeneric(). Now properly delegates to translation engine.
 */

// Wrappers-only policy: no unwrapped detection

interface ReferenceChunk {
  model?: string | undefined;
  [key: string]: unknown;
}

export class FormatConvertingStreamProcessor implements StreamProcessor {
  public res: Response;
  private readonly sourceFormat: RequestFormat;
  private readonly targetFormat: RequestFormat;
  private readonly ollamaEndpoint: OllamaEndpoint;
  // Stats from the backend's final chunk, sent with the Ollama done frame
  private ollamaFinalStats: Record<string, unknown> = {};
  // Use BufferManager components for all buffering
  private readonly mainBuffer: BufferManager;
  private readonly toolCallBuffer: BufferManager;
  private readonly unifiedDetectionBuffer: BufferManager; // Ollama→OpenAI XML accumulation
  private readonly unifiedDetectionBufferOpenAI: BufferManager; // OpenAI→Ollama XML accumulation
  private streamClosed: boolean = false;
  private doneSent: boolean = false;
  private isPotentialToolCall: boolean = false;
  private toolCallAlreadySent: boolean = false; // Flag to prevent processing after tool call sent
  private xmlToolCallsSent: boolean = false;
  private knownToolNames: string[] = [];
  private model: string | null = null;
  // Incomplete trailing SSE line from the previous chunk
  private sseLineRemainder: string = "";
  private readonly sourceProvider: LLMProvider;
  private readonly targetProvider: LLMProvider;
  private translationContext: ConversionContext;
  private conversionQueue: Promise<void>;
  // Unified partial XML detection state
  private partialToolCallState: PartialToolCallState | null = null;
  // State for OpenAI→Ollama path
  private partialToolCallStateOpenAI: PartialToolCallState | null = null;
  // Native OpenAI tool_call deltas, keyed by index, sent to Ollama clients as one chunk
  private readonly nativeToolCalls = new Map<number, ExtractedToolCall & { arguments: string }>();
  // Use reusable components
  private readonly openaiConverter: OpenAIConverter = new OpenAIConverter();

  constructor(
    res: Response,
    sourceFormat: RequestFormat,
    targetFormat: RequestFormat,
    options?: {
      ollamaEndpoint?: OllamaEndpoint;
    }
  ) {
    this.res = res;
    this.sourceFormat = sourceFormat;
    this.targetFormat = targetFormat;
    this.ollamaEndpoint = options?.ollamaEndpoint ?? "chat";
    // Initialize BufferManager instances (for buffering)
    this.mainBuffer = new BufferManager(
      config.performance.maxStreamBufferSize,
      "MainStreamBuffer"
    );
    this.toolCallBuffer = new BufferManager(
      config.performance.maxToolCallBufferSize,
      "ToolCallBuffer"
    );
    this.unifiedDetectionBuffer = new BufferManager(
      config.performance.maxToolCallBufferSize,
      "UnifiedDetectionBuffer"
    );
    this.unifiedDetectionBufferOpenAI = new BufferManager(
      config.performance.maxToolCallBufferSize,
      "UnifiedDetectionBufferOpenAI"
    );
    this.streamClosed = false;
    this.isPotentialToolCall = false;
    this.toolCallAlreadySent = false;
    this.knownToolNames = [];
    this.model = null;
    this.sourceProvider = formatToProvider(sourceFormat);
    this.targetProvider = formatToProvider(targetFormat);
    this.translationContext = createConversionContext(this.sourceProvider, this.targetProvider);
    this.conversionQueue = Promise.resolve();
    this.partialToolCallState = null;
    this.partialToolCallStateOpenAI = null;

    logger.debug(
      `[STREAM PROCESSOR] Initialized FormatConvertingStreamProcessor (${sourceFormat} -> ${targetFormat})`,
    );

    const contentType = targetFormat === FORMAT_OPENAI
      ? "text/event-stream"
      : "application/x-ndjson";
    this.res.setHeader("Content-Type", contentType);
    this.res.setHeader("Cache-Control", "no-cache");
    this.res.setHeader("Connection", "keep-alive");
  }

  private writeOllamaChunk(chunk: unknown): void {
    this.res.write(`${JSON.stringify(chunk)}\n`);
  }

  private collectNativeToolCalls(deltas: unknown[]): void {
    for (const delta of deltas) {
      if (!delta || typeof delta !== "object") { continue; }
      const record = delta as { index?: unknown; function?: { name?: unknown; arguments?: unknown } };
      const index = typeof record.index === "number" ? record.index : this.nativeToolCalls.size;
      const entry = this.nativeToolCalls.get(index) ?? { name: "", arguments: "" };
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
    if (calls.length === 0) {
      return;
    }
    // Earlier lines must be written first
    this.processBuffer();
    const chunk = ollamaToolCallChunk(this.ollamaEndpoint, this.model ?? "unknown-model", calls);
    this.enqueueWrite(() => this.writeOllamaChunk(chunk));
  }

  private writeOllamaDone(): void {
    this.writeOllamaChunk(ollamaDoneChunk(this.ollamaEndpoint, this.model ?? "unknown-model", this.ollamaFinalStats));

    this.doneSent = true;
  }
  setTools(tools?: OpenAITool[]): void {
    // Use formatUtils for tool name extraction
    this.knownToolNames = extractToolNames(tools ?? []);
    logger.debug(
      `[STREAM PROCESSOR] FormatConverter known tool names set (${this.knownToolNames.length}):`,
      this.knownToolNames,
    );
    this.translationContext.knownToolNames = this.knownToolNames;
    this.translationContext.enableXMLToolParsing = this.knownToolNames.length > 0;
  }

  processChunk(chunk: Buffer | string): void {
    if (this.streamClosed) { return; }

    const chunkStr = chunk.toString();
    logger.debug(`[FC DEBUG] processChunk: source=${this.sourceFormat}, target=${this.targetFormat}, chunk="${chunkStr.substring(0, 100)}"`);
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
            // end() flushes pending lines before the terminal frame
            this.sseLineRemainder = "";
            this.end();
            return;
          }

          try {
            const parsedChunk = JSON.parse(data) as OpenAIStreamChunk;
            if (parsedChunk.model) { this.model = parsedChunk.model; }

            const choice = parsedChunk.choices[0];
            const toolCallDeltas = choice?.delta?.tool_calls;
            if (Array.isArray(toolCallDeltas) && toolCallDeltas.length > 0) {
              this.collectNativeToolCalls(toolCallDeltas);
              if (!choice?.delta?.content && !choice?.finish_reason) {
                continue;
              }
            }
            if (choice?.finish_reason) {
              this.flushNativeToolCalls();
            }

            const contentDelta = choice?.delta?.content;

            if (contentDelta) {
              // Use unified partial extraction for OpenAI→Ollama with BufferManager
              this.unifiedDetectionBufferOpenAI.append(contentDelta);
              const extraction = attemptPartialToolCallExtraction(
                this.unifiedDetectionBufferOpenAI.getContent(),
                this.knownToolNames,
                this.partialToolCallStateOpenAI
              );

              if (extraction.complete && extraction.toolCall) {
                const xmlContent = extraction.content ?? "";
                const bufferContent = this.unifiedDetectionBufferOpenAI.getContent();
                const idx = extraction.startIndex ?? bufferContent.indexOf(xmlContent);
                const before = idx > 0 ? bufferContent.substring(0, idx) : "";
                if (before) {
                  const beforeChunk = {
                    ...parsedChunk,
                    choices: [{ ...parsedChunk.choices[0], delta: { content: before } }]
                  };
                  this.mainBuffer.append(`data: ${JSON.stringify(beforeChunk)}\n\n`);
                }

                // Reuse existing Ollama handler by setting toolCallBuffer for wrapper-based extraction
                this.toolCallBuffer.setContent(xmlContent);
                const handled = this.handleDetectedXMLToolCallForOllama(parsedChunk as ReferenceChunk);
                if (handled) {
                  const endPos = idx + xmlContent.length;
                  const remainder = endPos < bufferContent.length
                    ? bufferContent.substring(endPos)
                    : "";
                  this.unifiedDetectionBufferOpenAI.setContent(remainder);
                  this.partialToolCallStateOpenAI = null;
                  this.resetToolCallState();
                  continue;
                }
              }

              this.partialToolCallStateOpenAI = extraction.partialState ?? null;
              if (!this.partialToolCallStateOpenAI?.mightBeToolCall) {
                // No tool call likely, forward original line for conversion
                this.mainBuffer.append(line + "\n\n");
                this.unifiedDetectionBufferOpenAI.clear();
              } else {
                // Keep buffering - BufferManager already enforces size cap via maxSize
                // No manual trimming needed
              }
            } else {
              // Non-content delta; forward unless buffering a potential tool call
              if (!this.partialToolCallStateOpenAI?.mightBeToolCall) {
                this.mainBuffer.append(line + "\n\n");
              } else {
                logger.debug("[STREAM PROCESSOR] FC: Holding non-content chunk during potential tool call buffering (OpenAI→Ollama)");
              }
            }
          } catch (error: unknown) {
            const errorMessage = extractErrorMessage(error);
            logger.error(
              "[STREAM PROCESSOR] FC: Error parsing OpenAI SSE chunk data:",
              errorMessage,
            );
            logger.debug("[STREAM PROCESSOR] FC: Unparseable chunk data:", data);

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

  private handleDetectedXMLToolCallForOllama(referenceChunk: ReferenceChunk): boolean {
    const bufferContent = this.toolCallBuffer.getContent();
    logger.debug(
      "[STREAM PROCESSOR] FC: Attempting to handle detected tool call XML for Ollama:",
      bufferContent,
    );
    try {
      // Use unified extraction (tries wrapper first, then direct extraction)
      // This handles both models that follow instructions (use wrapper) and those that don't
      const toolCalls: ExtractedToolCall[] = extractToolCallsUnified(
        bufferContent,
        this.knownToolNames,
      );

      if (toolCalls.length === 0) {
        logger.debug(
          "[STREAM PROCESSOR] FC: Failed to parse buffered XML as tool call.",
        );
        return false;
      }

      const ollamaToolCall = ollamaToolCallChunk(
        this.ollamaEndpoint,
        this.model ?? referenceChunk.model ?? "unknown-model",
        toolCalls,
      );

      // Queue text that preceded the call first
      this.processBuffer();
      this.enqueueWrite(() => this.writeOllamaChunk(ollamaToolCall));
      logger.debug("[STREAM PROCESSOR] FC: Sent Ollama tool_call chunk.");

      // Don't send done message here! Let backend's done signal propagate naturally.
      // Sending done immediately causes client to think stream is complete,
      // but we need to wait for backend's natural done signal to properly close the stream.
      // This was causing clients to loop because stream never properly completed.

      // Mark that tool call was sent
      this.toolCallAlreadySent = true;

      return true; // Indicate success
    } catch (error: unknown) {
      const errorMessage = extractErrorMessage(error);
      logger.error(
        "[STREAM PROCESSOR] FC: Error handling XML tool call for Ollama:",
        errorMessage,
      );
      return false;
    }
  }

  // Flushes the XML buffer as regular text content for Ollama client
  private flushXMLBufferAsTextForOllama(referenceChunk: ReferenceChunk): void {
    const bufferContent = this.toolCallBuffer.getContent();
    logger.debug(
      "[STREAM PROCESSOR] FC: Flushing XML tool call buffer as text for Ollama:",
      bufferContent,
    );
    if (bufferContent) {
      const chunk = ollamaTextChunk(this.ollamaEndpoint, this.model ?? referenceChunk.model ?? "unknown-model", bufferContent);
      this.enqueueWrite(() => this.writeOllamaChunk(chunk));
    }
    this.resetToolCallState();
  }

  // Handles end of stream when buffering XML for Ollama target
  private handleEndOfStreamWhileBufferingXML(): void {
    logger.debug(
      "[STREAM PROCESSOR] FC: Stream ended while buffering XML. Final check.",
    );

    try {
      // Try to handle the XML now that we have the complete buffer using wrappers-only parsing
      const handled = this.handleDetectedXMLToolCallForOllama({
        model: this.model ?? undefined,
      });
      if (handled) {
        logger.debug(
          "[STREAM PROCESSOR] FC: Successfully handled tool call at end of stream.",
        );
        this.resetToolCallState();
        return; // Handled
      }
    } catch (error: unknown) {
      const errorMessage = extractErrorMessage(error);
      logger.debug(
        "[STREAM PROCESSOR] FC: Error processing XML at end of stream:",
        errorMessage,
      );
    }

    // If validation or handling failed, flush as text
    logger.debug(
      "[STREAM PROCESSOR] FC: Failed to handle/validate XML at end of stream, flushing as text.",
    );
    this.flushXMLBufferAsTextForOllama({ model: this.model ?? undefined });
    this.enqueueDone();
  }

  // Every client write goes through this queue so output keeps backend order.
  private enqueueConversion(task: () => void | Promise<void>, piece: string): void {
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
    const payload = chunks.map((c) => formatSSEChunk(c as OpenAIStreamChunk)).join("");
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

  /**
   * Convert and send a chunk via translateChunk().
   *
   * @param sourceChunk - The chunk in the source provider's format
   */
  private async convertAndSendChunk(sourceChunk: unknown): Promise<void> {
    // source → generic → target
    const convertedChunk = await translateChunk(
      sourceChunk,
      this.sourceProvider,
      this.targetProvider,
      this.translationContext
    );

    // translateChunk returns null if the chunk should be skipped (e.g., empty/invalid)
    if (convertedChunk === null) {
      return;
    }

    this.forwardChunkDirectly(convertedChunk);
  }

  private forwardChunkDirectly(chunk: unknown): void {
    if (this.targetFormat === FORMAT_OPENAI) {
      this.res.write(formatSSEChunk(chunk as OpenAIStreamChunk));
      return;
    }
    const shaped = toOllamaShape(this.ollamaEndpoint, chunk as Record<string, unknown>);
    if (shaped["done"] === true) {
      // enqueueDone writes the one terminal frame
      const { eval_count, prompt_eval_count } = shaped;
      this.ollamaFinalStats = {
        ...(eval_count !== undefined ? { eval_count } : {}),
        ...(prompt_eval_count !== undefined ? { prompt_eval_count } : {}),
      };
      const text = shaped["message"] ? (shaped["message"] as { content?: unknown }).content : shaped["response"];
      if (!text) {
        return;
      }
      shaped["done"] = false;
    }
    this.writeOllamaChunk(shaped);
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

  private resetToolCallState(): void {
    this.isPotentialToolCall = false;
    this.toolCallBuffer.clear();
    logger.debug("[STREAM PROCESSOR] FC: Tool call state reset.");
  }

  private chunkHasNativeToolCalls(chunk: unknown): boolean {
    if (chunk === null || typeof chunk !== 'object') {
      return false;
    }

    const record = chunk as Record<string, unknown>;
    const directToolCalls = record['tool_calls'];
    if (Array.isArray(directToolCalls) && directToolCalls.length > 0) {
      return true;
    }

    const messageValue = record['message'];
    if (messageValue && typeof messageValue === 'object') {
      const messageRecord = messageValue as Record<string, unknown>;
      const messageToolCalls = messageRecord['tool_calls'];
      if (Array.isArray(messageToolCalls) && messageToolCalls.length > 0) {
        return true;
      }
    }

    return false;
  }

  /**
   * Flush pending text content from unified buffer to OpenAI stream
   */
  private flushPendingTextToOpenAI(): void {
    if (!this.unifiedDetectionBuffer.hasContent()) {
      return;
    }
    const textChunk = this.openaiConverter.createStreamChunk(
      null,
      this.model ?? 'unknown-model',
      this.unifiedDetectionBuffer.getContent(),
      null
    );
    this.enqueueSSEChunks([textChunk]);
    this.unifiedDetectionBuffer.clear();
  }

  /**
   * Handle detected complete tool call for Ollama → OpenAI conversion
   * Flushes preface text, sends tool call sequence, updates state
   */
  private sendCompleteToolCallToOpenAI(extraction: PartialExtractionResult): void {
    const calls = extractedCalls(extraction);
    if (!extraction.complete || calls.length === 0) {
      return;
    }

    const xmlContent = extraction.content ?? "";
    const detectionBufferContent = this.unifiedDetectionBuffer.getContent();
    const idx = extraction.startIndex ?? detectionBufferContent.indexOf(xmlContent);

    const preface = idx > 0 ? detectionBufferContent.substring(0, idx) : "";
    if (preface) {
      const textChunk = this.openaiConverter.createStreamChunk(
        null,
        this.model ?? 'unknown-model',
        preface,
        null
      );
      this.enqueueSSEChunks([textChunk]);
    }

    this.enqueueSSEChunks(createToolCallStreamChunks(calls, this.model ?? 'unknown-model'));

    // The tool call sequence ends the turn; later backend content is dropped
    this.toolCallAlreadySent = true;
    this.xmlToolCallsSent = true;
    this.unifiedDetectionBuffer.clear();
    this.partialToolCallState = null;
    this.isPotentialToolCall = false;
  }

  /**
   * Handle tool call detection and processing for Ollama → OpenAI conversion
   * Accumulates response content and detects XML tool call wrappers
   * @returns true if processing should continue to next chunk, false if chunk should be enqueued for conversion
   */
  private handleOllamaToOpenAIToolCalls(ollamaChunk: OllamaStreamChunkFields): boolean {
    if (this.chunkHasNativeToolCalls(ollamaChunk)) {
      logger.debug("[STREAM PROCESSOR] FC: Detected native Ollama tool_calls; routing through translation layer");
      this.flushPendingTextToOpenAI();
      this.resetToolCallState();
      this.toolCallAlreadySent = true;
      return false; // Don't continue, let chunk be processed normally
    }

    if (this.xmlToolCallsSent) {
      return ollamaChunk.done !== true;
    }

    if (this.toolCallAlreadySent) {
      logger.debug("[STREAM PROCESSOR] FC: Tool call already sent, bypassing further accumulation");
      return false; // Don't continue, let chunk be processed normally
    }

    // Extract response content
    // Handle standard Ollama 'response' (legacy), 'message.content' (chat), AND OpenAI-like 'choices' (compat)
    // Also include 'thinking' field from qwen3 models if present
    const responseContent =
      (typeof ollamaChunk.response === 'string' ? ollamaChunk.response : '') ||
      ((typeof ollamaChunk.message?.content === 'string' ? ollamaChunk.message.content : '') +
        (typeof ollamaChunk.message?.thinking === 'string' ? ollamaChunk.message.thinking : '')) ||
      (ollamaChunk.choices?.[0]?.delta?.content ?? '') ||
      '';

    if (!responseContent) {
      return false; // No content to process
    }

    logger.debug(`[STREAM PROCESSOR] FC: Got content: "${responseContent.substring(0, 50)}..." (${responseContent.length} chars)`);

    // Accumulate to unified buffer and run parser
    this.unifiedDetectionBuffer.append(responseContent);

    const extraction = attemptPartialToolCallExtraction(
      this.unifiedDetectionBuffer.getContent(),
      this.knownToolNames,
      this.partialToolCallState ?? null
    );

    if (extraction.complete && extraction.toolCall) {
      this.sendCompleteToolCallToOpenAI(extraction);
      return true; // Continue to next chunk
    }

    // Not complete; update partial state and decide flushing
    this.partialToolCallState = extraction.partialState ?? null;

    if (this.partialToolCallState?.mightBeToolCall) {
      // Keep buffering - BufferManager already enforces size cap
      logger.debug("[STREAM PROCESSOR] FC: Buffering for potential tool call");
      return true; // Continue to next chunk (skip enqueueing)
    }

    // No potential tool call; flush as normal text and clear buffer
    this.flushPendingTextToOpenAI();

    return true; // We flushed the buffer (which includes this chunk), so it's handled
  }

  /**
   * Handle done signal when there's pending buffer content for OpenAI target
   * Attempts final tool call extraction before sending done signal
   */
  private handleDoneSignalWithPendingBuffer(): void {
    if (this.targetFormat !== FORMAT_OPENAI || !this.unifiedDetectionBuffer.hasContent()) {
      return;
    }

    if (!this.xmlToolCallsSent) {
      const finalExtraction = attemptPartialToolCallExtraction(
        this.unifiedDetectionBuffer.getContent(),
        this.knownToolNames,
        this.partialToolCallState ?? null,
        { final: true }
      );
      if (finalExtraction.complete && finalExtraction.toolCall) {
        this.sendCompleteToolCallToOpenAI(finalExtraction);
        return;
      }
      this.flushPendingTextToOpenAI();
    }
    this.unifiedDetectionBuffer.clear();
    this.partialToolCallState = null;
  }

  /**
   * Process a piece from OpenAI source (SSE format)
   * Handles "data: " prefix, [DONE] signals, and JSON parsing
   * @returns parsed JSON or null if piece should be skipped
   */
  private processOpenAISourcePiece(piece: string): unknown | null {
    const parsedPiece = parseSSEDataLine(piece);
    if (parsedPiece === null) {
      // Ignore comments and non-data fields in OpenAI stream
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
      return null; // Skip further processing for [DONE]
    }

    // Parse JSON and store model
    const sourceJson = JSON.parse(parsedPiece);
    if (typeof sourceJson === 'object' && sourceJson !== null && 'model' in sourceJson && sourceJson.model) {
      this.model = sourceJson.model as string;
    }
    return sourceJson;
  }

  /**
   * Process a piece from Ollama source (NDJSON format)
   * Handles tool call detection, done signals, and normal chunks
   * @returns object with shouldContinue flag and optional sourceJson for further processing
   */
  private processOllamaSourcePiece(piece: string): { shouldContinue: boolean; sourceJson?: unknown } {
    const sourceJson = JSON.parse(piece);
    if (typeof sourceJson === 'object' && sourceJson !== null && 'model' in sourceJson && sourceJson.model) {
      this.model = sourceJson.model as string;
    }

    // For Ollama -> OpenAI with tools: accumulate response content to detect wrappers
    logger.debug(
      `[STREAM PROCESSOR] FC: Checking accumulation conditions: source=${this.sourceFormat}, target=${this.targetFormat}, tools=${this.knownToolNames.length}`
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

    // Check if this is a done message
    const isDone = typeof sourceJson === 'object' && sourceJson !== null && 'done' in sourceJson && sourceJson.done === true;

    if (isDone) {
      logger.debug(
        "[STREAM PROCESSOR] Detected 'done: true' from Ollama source.",
      );

      // Always process backend's done signal, even if we sent a tool call
      // This ensures proper stream completion and prevents client loops
      // Before closing, flush any pending unified buffer
      this.handleDoneSignalWithPendingBuffer();

      // For OpenAI target, convert the final chunk (which will have finish_reason: "stop" or "tool_calls")
      // then send [DONE] after conversion completes
      if (this.targetFormat === FORMAT_OPENAI) {
        const chunkPayload = sourceJson as OpenAIResponse | OllamaStreamChunkFields;
        // The tool call sequence already carried the finish_reason
        if (!this.xmlToolCallsSent) {
          this.enqueueConversion(() => this.convertAndSendChunk(chunkPayload), piece);
        }
        this.enqueueDone();
        return { shouldContinue: true };
      } else {
        // Forward the 'done' message for Ollama target
        this.doneSent = true;
        this.enqueueWrite(() => this.writeOllamaChunk(sourceJson));
        logger.debug("[STREAM PROCESSOR] FC: Forwarded backend done signal to Ollama client");
        return { shouldContinue: true };
      }
    }

    return { shouldContinue: false, sourceJson };
  }

  // --- Generic Buffer Processing ---
  private processBuffer(): void {
    // Only process if not currently buffering an XML tool call for Ollama
    if (this.isPotentialToolCall && this.targetFormat === FORMAT_OLLAMA) {
      logger.debug(
        "[STREAM PROCESSOR] FC: Holding buffer processing while accumulating XML.",
      );
      return;
    }

    let boundary;
    // Determine the separator based on the SOURCE format
    const separator = this.sourceFormat === FORMAT_OPENAI ? "\n\n" : "\n";
    let bufferContent = this.mainBuffer.getContent();

    while ((boundary = bufferContent.indexOf(separator)) !== -1) {
      const piece = bufferContent.substring(0, boundary);
      bufferContent = bufferContent.substring(boundary + separator.length);
      this.mainBuffer.setContent(bufferContent);

      if (piece.trim() === "") { continue; }

      try {
        let sourceJson: unknown;

        // Delegate to format-specific processing
        if (this.sourceFormat === FORMAT_OPENAI) {
          sourceJson = this.processOpenAISourcePiece(piece);
          if (sourceJson === null) {
            continue; // Skip this piece
          }
        } else {
          // Source is Ollama (ndjson)
          const result = this.processOllamaSourcePiece(piece);
          if (result.shouldContinue) {
            continue; // Skip to next piece
          }
          sourceJson = result.sourceJson;
        }

        const chunkPayload = sourceJson as OpenAIResponse | OllamaStreamChunkFields;
        this.enqueueConversion(() => this.convertAndSendChunk(chunkPayload), piece);
      } catch (error: unknown) {
        this.handleConversionError(error, piece);
      }
    }
  }

  end(): void {
    if (this.streamClosed) { return; }

    if (this.sseLineRemainder.trim() !== "") {
      const tail = this.sseLineRemainder;
      this.sseLineRemainder = "";
      this.processChunk(`${tail}\n`);
      if (this.streamClosed) { return; }
    }
    logger.debug(
      `[STREAM PROCESSOR] Backend stream ended (${this.sourceFormat}). Processing remaining buffer.`,
    );

    // If we were buffering XML for Ollama target when the stream ended, handle it
    if (
      this.isPotentialToolCall &&
      this.toolCallBuffer &&
      this.targetFormat === FORMAT_OLLAMA
    ) {
      this.handleEndOfStreamWhileBufferingXML();
    }
    // If we were buffering Ollama response for OpenAI target, try to parse final wrapper
    else if (
      this.sourceFormat === FORMAT_OLLAMA &&
      this.targetFormat === FORMAT_OPENAI &&
      this.unifiedDetectionBuffer.hasContent()
    ) {
      this.handleDoneSignalWithPendingBuffer();
    }

    // Process any remaining non-XML data in the main buffer
    else if (this.mainBuffer.hasContent()) {
      logger.debug(
        "[STREAM PROCESSOR] Processing final buffer content:",
        this.mainBuffer.getContent(),
      );
      // Add a final separator to ensure the last piece is processed
      const finalSeparator = this.sourceFormat === FORMAT_OPENAI ? "\n\n" : "\n";
      this.mainBuffer.append(finalSeparator);
      this.processBuffer(); // Process remaining buffer content
    }

    // Explicitly flush OpenAI->Ollama detection buffer if it has content
    // This handles cases where partial tool call detection buffered content but didn't complete
    if (
      this.sourceFormat === FORMAT_OPENAI &&
      this.targetFormat === FORMAT_OLLAMA &&
      this.unifiedDetectionBufferOpenAI.hasContent()
    ) {
      logger.debug("[STREAM PROCESSOR] Flushing pending OpenAI->Ollama buffer at end of stream");
      let content = this.unifiedDetectionBufferOpenAI.getContent();
      const flushText = (text: string): void => {
        const syntheticChunk = {
          id: `chatcmpl-${Date.now()}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: this.model ?? 'unknown-model',
          choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
        };
        this.enqueueConversion(() => this.convertAndSendChunk(syntheticChunk), text);
      };

      const finalExtraction = attemptPartialToolCallExtraction(
        content,
        this.knownToolNames,
        this.partialToolCallStateOpenAI,
        { final: true }
      );
      if (finalExtraction.complete && finalExtraction.content) {
        const idx = Math.max(finalExtraction.startIndex ?? content.indexOf(finalExtraction.content), 0);
        if (idx > 0) {
          flushText(content.slice(0, idx));
        }
        this.toolCallBuffer.setContent(finalExtraction.content);
        content = this.handleDetectedXMLToolCallForOllama({ model: this.model ?? undefined })
          ? ""
          : content.slice(idx);
      }
      if (content) {
        flushText(content);
      }
      this.unifiedDetectionBufferOpenAI.clear();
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


  private sendErrorToClient(errorMessage: string): void {
    handleStreamingBackendError(
      this.res,
      new Error(errorMessage),
      'FORMAT CONVERTING STREAM PROCESSOR',
      `Stream error: ${errorMessage}`
    );
    this.streamClosed = true;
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
    this.sendErrorToClient(errorMessage);
    this.closeStream();
  }

  handleDone(): void {
    this.end();
  }
}
