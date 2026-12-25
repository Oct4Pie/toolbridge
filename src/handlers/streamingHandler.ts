import { once } from "node:events";

import { logger } from "../logging/index.js";
import { isRecord } from "../translation/utils/typeGuards.js";
import { describeError } from "../utils/http/errorResponseHandler.js";

import { FORMAT_OLLAMA, FORMAT_OPENAI } from "./formatDetector.js";
import { FormatConvertingStreamProcessor } from "./stream/formatConvertingStreamProcessor.js";
import { OllamaLineJSONStreamProcessor } from "./stream/processors/OllamaLineJSONStreamProcessor.js";
import { OpenAISSEStreamProcessor } from "./stream/processors/OpenAISSEStreamProcessor.js";

import type {
  RequestFormat,
  OpenAITool,
  StreamProcessor,
  OllamaEndpoint,
} from "../types/index.js";
import type { Response } from "express";
import type { Readable } from "stream";

/**
 * A tool call is sent once it is all there. While the model writes a long one,
 * a client or a server in between could take the silence for a dead connection.
 */
const KEEP_ALIVE_MS = 10_000;

async function pipeTranslated(
  source: Readable,
  res: Response,
  processor: StreamProcessor,
  onStreamError: (() => void) | undefined,
): Promise<void> {
  const clientClosed = new AbortController();
  const disconnect = (): void => {
    clientClosed.abort();
    source.destroy();
  };
  res.once("close", disconnect);
  const keepAlive = setInterval(() => processor.keepAlive(), KEEP_ALIVE_MS);
  if (!source.readableObjectMode) {
    source.setEncoding("utf8");
  }

  try {
    for await (const chunk of source) {
      if (res.writableEnded || res.destroyed) {
        break;
      }
      await processor.processChunk(chunk);
      if (processor instanceof FormatConvertingStreamProcessor) {
        await processor.flushWrites();
      }
      // The gateway, which has its own error handler, reads on to the end: the
      // token usage comes last. Leaving the loop closes the backend's stream.
      if (!onStreamError && processor.stopEarly?.()) {
        logger.debug("[STREAM] Stopped the model: it made up a tool result.");
        break;
      }
      if (
        res.writableNeedDrain &&
        !res.writableEnded &&
        !clientClosed.signal.aborted
      ) {
        const signal = AbortSignal.any([
          clientClosed.signal,
          AbortSignal.timeout(30_000),
        ]);
        try {
          await once(res, "drain", { signal });
        } catch (error) {
          if (signal.aborted) {
            res.destroy();
          }
          throw error;
        }
      }
    }
    if (!res.writableEnded && !res.destroyed) {
      processor.end();
    }
  } catch (error: unknown) {
    if (res.writableEnded || res.destroyed || clientClosed.signal.aborted) {
      return;
    }
    if (onStreamError) {
      onStreamError();
    } else {
      const message = describeError(error);
      logger.error(`[STREAM] ${message}`);
      processor.closeStreamWithError?.(`Stream error from backend: ${message}`);
    }
  } finally {
    clearInterval(keepAlive);
    res.removeListener("close", disconnect);
  }
}

export function setupStreamHandler(
  backendStream: Readable,
  res: Response,
  clientRequestFormat: RequestFormat = FORMAT_OPENAI,
  backendFormat: RequestFormat = FORMAT_OPENAI,
  tools: OpenAITool[] = [],
  streamOptions?: { include_usage?: boolean },
  clientRequestBody?: unknown,
  ollamaEndpoint: OllamaEndpoint = "chat",
  onStreamError?: () => void,
  maxCalls?: number,
): void {
  logger.debug(
    `[STREAM] Setting up handler: client=${clientRequestFormat}, backend=${backendFormat}`,
  );
  logger.debug(`[STREAM] Tools received:`, tools.length, tools);
  logger.debug(`[STREAM] Stream options:`, streamOptions);

  logger.debug(
    `[STREAM DEBUG] clientFormat=${clientRequestFormat}, backendFormat=${backendFormat}`,
  );

  let processor: StreamProcessor;

  if (
    clientRequestFormat === FORMAT_OPENAI &&
    backendFormat === FORMAT_OPENAI
  ) {
    logger.debug("[STREAM] Using OpenAI SSE processor (OpenAI backend).");
    logger.debug("[STREAM DEBUG] Using OpenAI SSE processor");
    const n = isRecord(clientRequestBody) ? clientRequestBody["n"] : undefined;
    const baseProcessor = new OpenAISSEStreamProcessor(
      res,
      typeof n === "number" ? n : 1,
    );
    baseProcessor.setStreamOptions(streamOptions);
    processor = baseProcessor;
    if (processor.setTools) {
      processor.setTools(tools);
    }
  } else if (
    clientRequestFormat === FORMAT_OLLAMA &&
    backendFormat === FORMAT_OLLAMA
  ) {
    logger.debug(
      "[STREAM] Using Ollama Line-JSON processor (Ollama native backend).",
    );
    logger.debug(
      "[STREAM DEBUG] Using Ollama Line-JSON processor (Ollama → Ollama)",
    );
    processor = new OllamaLineJSONStreamProcessor(res, {
      endpoint: ollamaEndpoint,
    });
    if (processor.setTools) {
      processor.setTools(tools);
    }
  } else {
    logger.debug(
      `[STREAM] Using format converting processor (${backendFormat} -> ${clientRequestFormat}).`,
    );
    logger.debug(
      `[STREAM DEBUG] Using FormatConvertingStreamProcessor (${backendFormat} → ${clientRequestFormat})`,
    );
    processor = new FormatConvertingStreamProcessor(
      res,
      backendFormat,
      clientRequestFormat,
      { ollamaEndpoint },
    );
    if (processor.setTools) {
      processor.setTools(tools);
    }
  }

  if (maxCalls !== undefined) {
    processor.limitCalls?.(maxCalls);
  }
  void pipeTranslated(backendStream, res, processor, onStreamError);
}
