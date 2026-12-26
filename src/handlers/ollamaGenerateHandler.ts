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
import { noteReply } from "../utils/http/requestLog.js";
import { validateTools } from "../utils/toolValidation.js";

import { FORMAT_OLLAMA, FORMAT_OPENAI } from "./formatDetector.js";
import { handleNonStreamingResponse } from "./nonStreamingHandler.js";
import { ollamaDoneChunk } from "./stream/components/ollamaChunks.js";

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

const isFilled = (value: unknown): boolean =>
  Array.isArray(value) ? value.length > 0 : Boolean(value);

/** The fields in use that a chat can't carry: they are about the prompt itself. */
function promptOnlyFields(body: OllamaRequest): string[] {
  const { raw, suffix, template, context } = body;
  return Object.entries({ raw, suffix, template, context })
    .filter(([, value]) => isFilled(value))
    .map(([name]) => `"${name}"`);
}

/** Whether even an Ollama backend has to get the request as a chat. */
function needsChat(body: OllamaRequest): boolean {
  if (isFilled(body.messages) || !body.prompt) {
    return isFilled(body.messages);
  }
  // media.policy "strip" replaces refused images in chat messages.
  const mayStripImages =
    isFilled(body.images) &&
    configService.getMediaPolicy() === "strip" &&
    promptOnlyFields(body).length === 0;
  return isFilled(body.tools) || mayStripImages;
}

/** Ollama's answer to an empty prompt, which loads or unloads the model. */
function loadedReply({ model, keep_alive }: OllamaRequest): unknown {
  const unload = Number.parseFloat(String(keep_alive)) === 0;
  return ollamaDoneChunk("generate", model, {
    done_reason: unload ? "unload" : "load",
  });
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

  const { messages, ...generateRequest } = req.body;
  const { prompt } = generateRequest;
  // Ollama gets the request as it is, so that all of its options work.
  const passOn = backendTargetFormat === FORMAT_OLLAMA && !needsChat(req.body);

  if (!passOn) {
    if (!prompt && !isFilled(messages)) {
      res.json(loadedReply(req.body));
      return;
    }
    const promptOnly = promptOnlyFields(req.body);
    if (promptOnly.length > 0) {
      const reason =
        backendTargetFormat === FORMAT_OLLAMA
          ? "together with tools or messages"
          : "here: the backend takes chat messages, not prompts. If it has /v1/completions, use that instead";
      sendValidationError(
        res,
        `${promptOnly.join(", ")} can't be used ${reason}`,
        "OLLAMA GENERATE",
      );
      return;
    }
    if (prompt && !isFilled(messages)) {
      req.body.messages = promptToMessages(prompt, req.body);
      logger.debug(
        "[FORMAT] Converted Ollama prompt to messages array for generate endpoint",
      );
    }
  }

  try {
    logger.debug(
      `[FORMAT] Translating generate request: ${clientProvider} -> ${backendProvider}`,
    );
    const backendPayload = passOn
      ? generateRequest
      : await translationService.translateRequest(
          req.body,
          clientProvider,
          backendProvider,
          knownToolNames,
          configService.shouldPassTools(req.headers, req.body.model),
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
      noteReply(res, finalResponse);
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
