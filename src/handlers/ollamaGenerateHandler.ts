import { logger } from "../logging/index.js";
import { toolSchemasOf } from "../parsers/xml/index.js";
import {
  backendService,
  configService,
  formatDetectionService,
  translationService,
} from "../services/index.js";
import { extractToolNames } from "../translation/utils/formatUtils.js";
import { clientSignal } from "../utils/http/clientSignal.js";
import {
  handleStreamingBackendError,
  sendValidationError,
} from "../utils/http/errorResponseHandler.js";
import { redactHeaders } from "../utils/http/index.js";
import { validateTools } from "../utils/toolValidation.js";

import { FORMAT_OLLAMA, FORMAT_OPENAI } from "./formatDetector.js";
import { handleNonStreamingResponse } from "./nonStreamingHandler.js";

import type {
  OpenAITool,
  OllamaMessage,
  OllamaRequest,
  OllamaResponse,
  RequestFormat,
} from "../types/index.js";
import type { Request, Response } from "express";
import type { Readable } from "stream";

interface GenerateRequest extends Request {
  body: OllamaRequest;
}

/** A generate request as chat messages, keeping its system prompt and images. */
function promptToMessages(
  prompt: string,
  { system, images }: OllamaRequest,
): OllamaMessage[] {
  return [
    ...(typeof system === "string" && system !== ""
      ? [{ role: "system" as const, content: system }]
      : []),
    {
      role: "user",
      content: prompt,
      ...(Array.isArray(images) && { images }),
    },
  ];
}

const ollamaGenerateHandler = async (
  req: GenerateRequest,
  res: Response,
): Promise<void> => {
  logger.debug("\n--- New Ollama Generate Request ---");
  logger.debugJson("[CLIENT REQUEST] Headers:", redactHeaders(req.headers));
  logger.debugJson("[CLIENT REQUEST] Body:", req.body);
  logger.debug("[CLIENT REQUEST] URL:", req.url);

  if (typeof req.body?.model !== "string" || req.body.model.trim() === "") {
    sendValidationError(
      res,
      'Missing or invalid "model" in request body',
      "OLLAMA GENERATE",
    );
    return;
  }

  if (
    !req.body.prompt &&
    (!Array.isArray(req.body.messages) || req.body.messages.length === 0)
  ) {
    sendValidationError(
      res,
      'Missing "prompt" or "messages" in request body',
      "OLLAMA GENERATE",
    );
    return;
  }

  if (req.body.prompt && !req.body.messages) {
    req.body.messages = promptToMessages(req.body.prompt, req.body);
    logger.debug(
      "[FORMAT] Converted Ollama prompt to messages array for generate endpoint",
    );
  }

  const clientFormat: RequestFormat = FORMAT_OLLAMA;
  const backendTargetFormat: RequestFormat =
    configService.getBackendMode() === "ollama" ? FORMAT_OLLAMA : FORMAT_OPENAI;
  logger.debug(
    `[FORMAT] Target backend format for generate endpoint: ${backendTargetFormat}`,
  );

  const clientProvider =
    formatDetectionService.getProviderFromFormat(clientFormat);
  const backendProvider =
    formatDetectionService.getProviderFromFormat(backendTargetFormat);

  const toolsError = validateTools(req.body.tools);
  if (toolsError) {
    sendValidationError(res, toolsError, "OLLAMA GENERATE");
    return;
  }

  const originalTools: OpenAITool[] = Array.isArray(req.body.tools)
    ? (req.body.tools as OpenAITool[])
    : [];
  const knownToolNames = extractToolNames(originalTools);

  try {
    logger.debug(
      `[FORMAT] Translating generate request: ${clientProvider} -> ${backendProvider}`,
    );
    const backendPayload = await translationService.translateRequest(
      req.body,
      clientProvider,
      backendProvider,
      knownToolNames,
      configService.shouldPassTools(req.headers),
    );
    logger.debugJson(
      "[CONVERTED REQUEST] Payload for backend:",
      backendPayload,
    );

    const clientRequestedStream = Boolean(req.body.stream);
    const clientAuthHeader = req.headers.authorization;
    const clientHeaders = req.headers;
    const targetProvider = formatDetectionService.determineProvider(
      backendTargetFormat,
      configService.getBackendUrl(),
    );

    const backendResponseOrStream = (await backendService.sendRequest(
      backendPayload,
      clientRequestedStream,
      backendTargetFormat,
      targetProvider,
      typeof clientAuthHeader === "string" ? clientAuthHeader : undefined,
      clientHeaders,
      clientSignal(res),
    )) as OllamaResponse | Readable;

    if (!clientRequestedStream) {
      logger.debug(
        "[RESPONSE] Received non-streaming generate response from backend.",
      );

      const finalResponse = (await handleNonStreamingResponse(
        backendResponseOrStream,
        clientFormat,
        backendTargetFormat,
        knownToolNames,
        "generate",
        toolSchemasOf(originalTools),
      )) as OllamaResponse;

      logger.debugJson(
        "[FINAL RESPONSE] Sending generate result to client:",
        finalResponse,
      );
      res.json(finalResponse);
      return;
    }

    logger.debug(
      "[RESPONSE] Received streaming generate response from backend. Initializing converter.",
    );

    res.setHeader("Content-Type", "application/x-ndjson");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    translationService.setupStreamTranslation(
      backendResponseOrStream as Readable,
      res,
      clientFormat,
      backendTargetFormat,
      originalTools,
      {
        clientRequestBody: req.body,
        ollamaEndpoint: "generate",
      },
    );
  } catch (error: unknown) {
    if (res.destroyed) {
      logger.info("[GENERATE] The client left before the reply started.");
      return;
    }
    handleStreamingBackendError(
      res,
      error,
      "Error processing ollama generate request",
      undefined,
    );
  }
};

export default ollamaGenerateHandler;
