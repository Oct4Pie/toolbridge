import { Readable } from "node:stream";

import { logger } from "../logging/index.js";
import { toolSchemasOf } from "../parsers/xml/index.js";
import {
  configService,
  translationService,
  formatDetectionService,
  backendService,
} from "../services/index.js";
import { refuseFormatsOllamaLacks } from "../translation/converters/ollama/responseFormat.js";
import { extractToolNames } from "../translation/utils/formatUtils.js";
import {
  normalizeCustomTools,
  toCustomToolResponse,
  useCustomToolStream,
} from "../utils/customTools.js";
import { clientSignal } from "../utils/http/clientSignal.js";
import {
  handleStreamingBackendError,
  sendValidationError,
} from "../utils/http/errorResponseHandler.js";
import { redactHeaders } from "../utils/http/index.js";
import { noteReply } from "../utils/http/requestLog.js";
import {
  normalizeLegacyFunctions,
  toLegacyFunctionResponse,
  useLegacyFunctionStream,
} from "../utils/legacyFunctions.js";
import { prepareMediaForOllama } from "../utils/media/mediaPolicy.js";
import { validateTools } from "../utils/toolValidation.js";

import { withSecondTry } from "./askAgain/index.js";
import { FORMAT_OLLAMA, FORMAT_OPENAI } from "./formatDetector.js";
import { handleNonStreamingResponse } from "./nonStreamingHandler.js";

import type { ManagedChat } from "../gateway/chatContext.js";
import type {
  OpenAITool,
  OpenAIRequest,
  OpenAIResponse,
  OllamaRequest,
  OllamaResponse,
  BackendError,
  RequestFormat,
} from "../types/index.js";
import type { Request, Response } from "express";

interface ChatCompletionRequest extends Request {
  body: OpenAIRequest | OllamaRequest;
  headers: Request["headers"] & {
    authorization?: string | undefined;
    "x-backend-format"?: RequestFormat | undefined;
  };
}

interface ChatCompletionResponse extends Response {
  json(body: OpenAIResponse | { error: string }): this;
}

const headerBackendFormat = (
  value: string | string[] | undefined,
): RequestFormat | undefined => {
  const format = typeof value === "string" ? value.trim().toLowerCase() : "";
  return format === FORMAT_OPENAI || format === FORMAT_OLLAMA
    ? format
    : undefined;
};

/** How many calls to read from a reply. With native tools, it's the backend's. */
const maxCallsFor = (
  body: OpenAIRequest | OllamaRequest,
  passTools: boolean,
): number | undefined =>
  !passTools && (body as OpenAIRequest)["parallel_tool_calls"] === false
    ? 1
    : undefined;

const keepCalls = (response: OpenAIResponse, maxCalls = Infinity): void => {
  for (const { message } of response.choices ?? []) {
    if (message?.tool_calls) {
      message.tool_calls = message.tool_calls.slice(0, maxCalls);
    }
  }
};

const isExplicitOllamaAuth = (authHeader: string | undefined): boolean => {
  if (!authHeader) {
    return false;
  }

  return authHeader.trim().toLowerCase() === "bearer ollama";
};

const shouldRetryWithOllama = (
  error: unknown,
  previousTargetFormat: RequestFormat,
  clientFormat: RequestFormat,
  requestBody: OpenAIRequest | OllamaRequest,
): boolean => {
  if (
    previousTargetFormat === FORMAT_OLLAMA ||
    clientFormat !== FORMAT_OLLAMA
  ) {
    return false;
  }

  if (!error || typeof error !== "object") {
    return false;
  }

  const messageParts: string[] = [];
  const genericError = error as { message?: string };
  if (typeof genericError.message === "string") {
    messageParts.push(genericError.message);
  }

  const responseError = (
    error as { response?: { data?: { error?: { message?: string } } } }
  ).response?.data?.error?.message;
  if (typeof responseError === "string") {
    messageParts.push(responseError);
  }

  const combinedMessage = messageParts.join(" ").toLowerCase();
  if (!combinedMessage.includes("not a valid model id")) {
    return false;
  }

  const candidateModel = (requestBody as OllamaRequest).model;
  if (typeof candidateModel === "string" && candidateModel.includes("/")) {
    return false;
  }

  return true;
};

/**
 * Which error to report when Ollama was asked for a model the backend doesn't
 * know. Ollama's own says more only if it does have the model.
 */
function errorAfterRetry(first: unknown, fromOllama: unknown): unknown {
  const { status, response } = fromOllama as BackendError;
  const unknownModel = status !== undefined && (!response || status === 404);
  return unknownModel ? first : fromOllama;
}

const chatCompletionsHandler = async (
  req: ChatCompletionRequest,
  res: ChatCompletionResponse,
): Promise<void> => {
  const managed = res.locals["managedChat"] as ManagedChat | undefined;
  logger.debug("\n--- New Chat Completions Request ---");
  logger.debugJson("[CLIENT REQUEST] Headers:", redactHeaders(req.headers));
  logger.debugJson("[CLIENT REQUEST] Body:", req.body);
  logger.debug("[CLIENT REQUEST] URL:", req.url);

  const clientRequestFormat: RequestFormat =
    formatDetectionService.detectRequestFormat(
      req.body,
      req.headers,
      managed ? req.path : req.url,
    );
  logger.debug(
    `[FORMAT] Detected client request format: ${clientRequestFormat} (from URL: ${req.url})`,
  );

  let backendTargetFormat: RequestFormat =
    (managed
      ? undefined
      : headerBackendFormat(req.headers["x-backend-format"])) ??
    (configService.getBackendMode() === "ollama"
      ? FORMAT_OLLAMA
      : FORMAT_OPENAI);
  const clientAuthHeader: string | undefined = req.headers.authorization;
  const explicitOllamaAuth = isExplicitOllamaAuth(clientAuthHeader);
  if (explicitOllamaAuth && clientRequestFormat === FORMAT_OPENAI) {
    backendTargetFormat = FORMAT_OLLAMA;
  }

  const clientProvider =
    formatDetectionService.getProviderFromFormat(clientRequestFormat);

  if (clientRequestFormat === FORMAT_OPENAI) {
    const openaiBody = req.body as OpenAIRequest;
    if (
      !Array.isArray(openaiBody.messages) ||
      openaiBody.messages.length === 0
    ) {
      sendValidationError(
        res,
        'Missing or invalid "messages" in OpenAI request body',
        "CHAT HANDLER",
      );
      return;
    }
  } else if (clientRequestFormat === FORMAT_OLLAMA) {
    const ollamaBody = req.body as OllamaRequest;
    if (
      !ollamaBody.prompt &&
      (!ollamaBody.messages || ollamaBody.messages.length === 0)
    ) {
      sendValidationError(
        res,
        'Missing "prompt" or "messages" in Ollama request body',
        "CHAT HANDLER",
      );
      return;
    }
  }

  const legacyFunctions =
    clientRequestFormat === FORMAT_OPENAI &&
    normalizeLegacyFunctions(req.body as unknown as Record<string, unknown>);

  const passTools = configService.shouldPassTools(req.headers, req.body.model);
  const customTools =
    clientRequestFormat === FORMAT_OPENAI
      ? normalizeCustomTools(
          req.body as unknown as Record<string, unknown>,
          passTools && !managed && backendTargetFormat === FORMAT_OPENAI,
        )
      : new Set<string>();

  let backendResponseOrStream:
    OpenAIResponse | OllamaResponse | Readable | undefined;

  const toolsError = validateTools(
    (req.body as OpenAIRequest | OllamaRequest).tools,
    clientRequestFormat === FORMAT_OPENAI,
  );
  if (toolsError) {
    sendValidationError(res, toolsError, "CHAT HANDLER");
    return;
  }

  let refusal: unknown;

  try {
    if (!managed && backendTargetFormat === FORMAT_OLLAMA) {
      refuseFormatsOllamaLacks(req.body);
    }
    const requestBody = req.body as OpenAIRequest | OllamaRequest;
    const originalTools: OpenAITool[] = Array.isArray(requestBody.tools)
      ? (requestBody.tools as OpenAITool[])
      : [];
    const streamOptions = (req.body as OpenAIRequest).stream_options;
    const maxCalls = maxCallsFor(requestBody, passTools);
    const knownToolNames: string[] = extractToolNames(originalTools);
    const responseToolNames =
      (req.body as OpenAIRequest).tool_choice === "none" ? [] : knownToolNames;

    const translateForBackend = async (
      targetFormat: RequestFormat,
      body = requestBody,
    ): Promise<unknown> => {
      const targetProviderForTranslate =
        formatDetectionService.getProviderFromFormat(targetFormat);

      if (clientRequestFormat !== targetFormat) {
        logger.debug(
          `[FORMAT] Converting request via translation engine: ${clientProvider} -> ${targetProviderForTranslate}`,
        );
      } else {
        logger.debug(
          `[FORMAT] Request format matches backend format (${clientRequestFormat}). Passing through translation layer for tool injection.`,
        );
      }

      const translated = await translationService.translateRequest(
        !managed && targetFormat === FORMAT_OLLAMA
          ? prepareMediaForOllama(body)
          : body,
        clientProvider,
        targetProviderForTranslate,
        knownToolNames,
        passTools,
      );

      logger.debugJson("[CONVERTED REQUEST] Payload for backend:", translated);

      return translated;
    };

    const clientRequestedStream: boolean = Boolean(req.body.stream);
    const clientHeaders: Record<string, string | string[] | undefined> =
      req.headers;

    logger.debug(`[FORMAT] Target backend format: ${backendTargetFormat}`);

    if (managed) {
      const result = await managed.dispatch(translateForBackend);
      backendResponseOrStream = result.body as
        OpenAIResponse | OllamaResponse | Readable;
      backendTargetFormat = result.format;
      if (!res.destroyed) {
        res.setHeader("Server-Timing", managed.serverTiming());
      }
    } else {
      const signal = clientSignal(res);
      let authHeader = clientAuthHeader;
      let backendPayload: unknown =
        await translateForBackend(backendTargetFormat);

      let targetProvider = explicitOllamaAuth
        ? "ollama"
        : formatDetectionService.determineProvider(
            backendTargetFormat,
            configService.getBackendUrl(),
          );
      logger.debug(`[PROVIDER] Target provider determined: ${targetProvider}`);

      try {
        backendResponseOrStream = (await backendService.sendRequest(
          backendPayload,
          clientRequestedStream,
          backendTargetFormat,
          targetProvider,
          clientAuthHeader,
          clientHeaders,
          signal,
        )) as OpenAIResponse | OllamaResponse | Readable;
      } catch (error: unknown) {
        if (
          !shouldRetryWithOllama(
            error,
            backendTargetFormat,
            clientRequestFormat,
            requestBody,
          )
        ) {
          throw error;
        }

        logger.warn(
          "[PROVIDER] Falling back to Ollama backend after invalid model response from OpenAI provider.",
        );
        refusal = error;
        backendTargetFormat = FORMAT_OLLAMA;
        backendPayload = await translateForBackend(backendTargetFormat);
        targetProvider = "ollama";
        authHeader = undefined;
        logger.debug(
          `[FORMAT] Target backend format after fallback: ${backendTargetFormat}`,
        );
        logger.debug(
          `[PROVIDER] Target provider determined: ${targetProvider}`,
        );

        backendResponseOrStream = (await backendService.sendRequest(
          backendPayload,
          clientRequestedStream,
          backendTargetFormat,
          targetProvider,
          undefined,
          clientHeaders,
          signal,
        )) as OpenAIResponse | OllamaResponse | Readable;
      }

      if (!passTools && configService.shouldAskAgain()) {
        backendResponseOrStream = (await withSecondTry(
          backendResponseOrStream,
          {
            request: requestBody as unknown as Record<string, unknown>,
            toolNames: responseToolNames,
            schemas: toolSchemasOf(originalTools),
            send: async ({ stream_options: _options, ...request }) =>
              backendService.sendRequest(
                await translateForBackend(backendTargetFormat, {
                  ...request,
                  stream: false,
                } as unknown as typeof requestBody),
                false,
                backendTargetFormat,
                targetProvider,
                authHeader,
                clientHeaders,
                signal,
              ),
          },
        )) as OpenAIResponse | OllamaResponse | Readable;
      }
    }

    if (!clientRequestedStream) {
      logger.debug("[RESPONSE] Received non-streaming response from backend.");

      const finalResponse = (await handleNonStreamingResponse(
        backendResponseOrStream,
        clientRequestFormat,
        backendTargetFormat,
        responseToolNames,
        "chat",
        toolSchemasOf(originalTools),
      )) as OpenAIResponse;
      keepCalls(finalResponse, maxCalls);

      logger.debugJson("[FINAL RESPONSE] Sending to client:", finalResponse);
      noteReply(res, finalResponse);
      const customResponse = toCustomToolResponse(finalResponse, customTools);
      res.json(
        legacyFunctions
          ? toLegacyFunctionResponse(customResponse)
          : customResponse,
      );
    } else {
      logger.debug(
        "[RESPONSE] Received stream from backend. Setting up stream handler.",
      );

      res.setHeader(
        "Content-Type",
        managed && clientRequestFormat === FORMAT_OLLAMA
          ? "application/x-ndjson"
          : "text/event-stream",
      );
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");

      const translationOptions: {
        streamOptions?: { include_usage?: boolean };
        clientRequestBody: OpenAIRequest | OllamaRequest;
        onStreamError?: () => void;
        maxCalls: number | undefined;
      } = {
        clientRequestBody: req.body,
        maxCalls,
      };

      if (streamOptions) {
        translationOptions.streamOptions = streamOptions;
      }

      if (legacyFunctions) {
        useLegacyFunctionStream(res);
      }
      useCustomToolStream(res, customTools);
      const source = backendResponseOrStream as Readable;
      if (managed) {
        translationOptions.onStreamError = () =>
          managed.streamError(res, clientRequestFormat);
        if (res.destroyed) {
          source.destroy();
          return;
        }
      }
      translationService.setupStreamTranslation(
        source,
        res,
        clientRequestFormat,
        backendTargetFormat,
        responseToolNames.length > 0 ? originalTools : [],
        translationOptions,
      );
    }
  } catch (error: unknown) {
    // Nothing reads the stream any more, and the gateway waits for it to end.
    if (backendResponseOrStream instanceof Readable) {
      backendResponseOrStream.destroy();
    }
    if (managed) {
      throw error;
    }
    if (res.destroyed) {
      logger.info("[CHAT HANDLER] The client left before the reply started.");
      return;
    }
    handleStreamingBackendError(
      res,
      refusal ? errorAfterRetry(refusal, error) : error,
      "Error processing chat completion request",
      undefined,
      clientRequestFormat,
    );
  }
};

export default chatCompletionsHandler;
