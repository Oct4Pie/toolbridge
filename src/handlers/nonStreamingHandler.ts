import { logger } from "../logging/index.js";
import {
  extractToolCallsUnified,
  textBeforeCalls,
} from "../parsers/xml/index.js";
import {
  translationService,
  formatDetectionService,
} from "../services/index.js";
import {
  extractErrorMessage,
  createOpenAIErrorPayload,
  createOllamaErrorPayload,
} from "../utils/http/errorResponseHandler.js";

import { FORMAT_OLLAMA, FORMAT_OPENAI } from "./formatDetector.js";

import type {
  OllamaEndpoint,
  OllamaResponse,
  OllamaResponseFields,
  OpenAIResponse,
  RequestFormat,
  ToolSchemas,
} from "../types/index.js";

export function shapeOllamaResponse(
  endpoint: OllamaEndpoint,
  response: unknown,
): unknown {
  if (!response || typeof response !== "object" || "error" in response) {
    return response;
  }
  const {
    message,
    response: text,
    ...rest
  } = response as Record<string, unknown>;
  const messageRecord =
    message && typeof message === "object"
      ? (message as Record<string, unknown>)
      : undefined;

  if (endpoint === "chat") {
    const content =
      typeof messageRecord?.["content"] === "string"
        ? messageRecord["content"]
        : typeof text === "string"
          ? text
          : "";
    return {
      ...rest,
      message: { role: "assistant", ...messageRecord, content },
    };
  }

  const toolCalls = messageRecord?.["tool_calls"];
  const content =
    typeof text === "string" && text !== ""
      ? text
      : typeof messageRecord?.["content"] === "string"
        ? messageRecord["content"]
        : "";
  return {
    ...rest,
    response: content,
    ...(Array.isArray(toolCalls) &&
      toolCalls.length > 0 && { tool_calls: toolCalls }),
  };
}

function processOpenAIChoice(
  choice: OpenAIResponse["choices"][number],
  knownToolNames: string[],
  toolSchemas: ToolSchemas | undefined,
): void {
  if (typeof choice?.message?.content !== "string" || !choice.message.content) {
    return;
  }

  if (choice.message.tool_calls && choice.message.tool_calls.length > 0) {
    return;
  }

  const content = choice.message.content;
  const extractedCalls = extractToolCallsUnified(
    content,
    knownToolNames,
    toolSchemas,
  );

  if (extractedCalls.length > 0) {
    logger.debug(
      `[NON-STREAMING] Extracted ${extractedCalls.length} XML tool call(s) from OpenAI response`,
    );

    choice.message.tool_calls = extractedCalls.map((call, index) => ({
      id: `call_${Date.now()}_${choice.index}_${index}`,
      type: "function" as const,
      function: {
        name: call.name,
        arguments:
          typeof call.arguments === "string"
            ? call.arguments
            : JSON.stringify(call.arguments ?? {}),
      },
    }));

    choice.message.content = textBeforeCalls(content, knownToolNames) || null;
    choice.finish_reason = "tool_calls";
  }
}

function processOpenAIXMLToolCalls(
  response: OpenAIResponse,
  knownToolNames: string[],
  toolSchemas: ToolSchemas | undefined,
): void {
  if (knownToolNames.length === 0) {
    return;
  }

  for (const choice of response.choices ?? []) {
    processOpenAIChoice(choice, knownToolNames, toolSchemas);
  }
}

function processOllamaXMLToolCalls(
  response: OllamaResponse,
  knownToolNames: string[],
  toolSchemas: ToolSchemas | undefined,
): void {
  if (knownToolNames.length === 0) {
    return;
  }

  const resp = response as unknown as OllamaResponseFields;

  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
  const content = resp.message?.content || resp.response;
  if (!content) {
    return;
  }

  const existingToolCalls = resp.message?.tool_calls;
  if (Array.isArray(existingToolCalls) && existingToolCalls.length > 0) {
    return;
  }

  const extractedCalls = extractToolCallsUnified(
    content,
    knownToolNames,
    toolSchemas,
  );

  if (extractedCalls.length > 0) {
    logger.debug(
      `[NON-STREAMING] Extracted ${extractedCalls.length} XML tool call(s) from Ollama response`,
    );

    const toolCalls = extractedCalls.map((call, index) => ({
      id: `call_${Date.now()}_${index}`,
      function: {
        index,
        name: call.name,
        arguments:
          typeof call.arguments === "object"
            ? (call.arguments as Record<string, unknown>)
            : (JSON.parse(String(call.arguments) || "{}") as Record<
                string,
                unknown
              >),
      },
    }));

    const text = textBeforeCalls(content, knownToolNames);
    if (resp.message) {
      resp.message.tool_calls = toolCalls;
      resp.message.content = text;
    }
    resp.response = text;
  }
}

async function convertNonStreamingResponse(
  backendResponse: unknown,
  clientFormat: RequestFormat,
  backendFormat: RequestFormat,
  knownToolNames: string[],
  toolSchemas: ToolSchemas | undefined,
): Promise<unknown> {
  logger.debug(
    `[NON-STREAMING] Handling response. Backend format: ${backendFormat}, Client format: ${clientFormat}`,
  );

  if (
    backendFormat === FORMAT_OPENAI &&
    backendResponse &&
    typeof backendResponse === "object"
  ) {
    processOpenAIXMLToolCalls(
      backendResponse as OpenAIResponse,
      knownToolNames,
      toolSchemas,
    );
  }

  if (clientFormat === backendFormat) {
    logger.debug(
      "[NON-STREAMING] Formats match. Processing XML tool calls before returning.",
    );

    if (
      clientFormat === FORMAT_OLLAMA &&
      backendResponse &&
      typeof backendResponse === "object"
    ) {
      processOllamaXMLToolCalls(
        backendResponse as OllamaResponse,
        knownToolNames,
        toolSchemas,
      );
    }

    return backendResponse as OpenAIResponse | OllamaResponse;
  }

  const sourceProvider =
    formatDetectionService.getProviderFromFormat(backendFormat);
  const targetProvider =
    formatDetectionService.getProviderFromFormat(clientFormat);

  logger.debug(
    `[NON-STREAMING] Converting response via translation engine: ${sourceProvider} -> ${targetProvider}`,
  );

  try {
    const translated = await translationService.translateResponse(
      backendResponse,
      sourceProvider,
      targetProvider,
      knownToolNames,
      toolSchemas,
    );

    logger.debug("[NON-STREAMING] Translation successful.");
    return translated as OpenAIResponse | OllamaResponse | unknown;
  } catch (error: unknown) {
    const errorMessage = extractErrorMessage(error);
    logger.error(
      `[NON-STREAMING] Error converting response from ${backendFormat} to ${clientFormat}:`,
      errorMessage,
    );

    const fullMessage = `Failed to convert backend response from ${backendFormat} to ${clientFormat}. Details: ${errorMessage}`;

    if (clientFormat === FORMAT_OPENAI) {
      return createOpenAIErrorPayload(fullMessage, "proxy_conversion_error");
    }

    if (clientFormat === FORMAT_OLLAMA) {
      return createOllamaErrorPayload(fullMessage);
    }

    return { error: fullMessage };
  }
}

export async function handleNonStreamingResponse(
  backendResponse: OpenAIResponse | OllamaResponse | unknown,
  clientFormat: RequestFormat = FORMAT_OPENAI,
  backendFormat: RequestFormat = FORMAT_OPENAI,
  knownToolNames: string[] = [],
  ollamaEndpoint: OllamaEndpoint = "chat",
  toolSchemas?: ToolSchemas,
): Promise<OpenAIResponse | OllamaResponse | unknown> {
  const response = await convertNonStreamingResponse(
    backendResponse,
    clientFormat,
    backendFormat,
    knownToolNames,
    toolSchemas,
  );
  return clientFormat === FORMAT_OLLAMA
    ? shapeOllamaResponse(ollamaEndpoint, response)
    : response;
}
