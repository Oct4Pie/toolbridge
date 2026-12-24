import {
  extractToolCallsUnified,
  textBeforeCalls,
} from "../../../parsers/xml/index.js";
import { isRecord, type UnknownRecord } from "../../utils/typeGuards.js";
import { logTransformation } from "../base.js";

import {
  generateId,
  normalizeOllamaToolCalls,
  parseOllamaTimestamp,
} from "./OllamaHelpers.js";

import type { OllamaResponseFields } from "../../../types/ollama.js";
import type {
  GenericLLMResponse,
  GenericMessage,
  GenericToolCall,
  ConversionContext,
} from "../../types/index.js";

const parseToolArguments = (args: unknown): Record<string, unknown> => {
  if (isRecord(args)) {
    return args;
  }
  if (typeof args === "string") {
    try {
      const parsed: unknown = JSON.parse(args);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
};

function finishFromDone(
  resp: Partial<OllamaResponseFields>,
): "stop" | "length" | null {
  if (resp.done !== true) {
    return null;
  }
  return resp.done_reason === "length" ? "length" : "stop";
}

// OpenAI choices are passed through untranslated, so read either spelling.
function finishReasonOf(choice: unknown): unknown {
  return isRecord(choice)
    ? (choice["finishReason"] ?? choice["finish_reason"])
    : undefined;
}

function thinkingOf(message: unknown): string | undefined {
  if (!isRecord(message)) {
    return undefined;
  }
  const value = message["reasoning_content"] ?? message["reasoning"];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Sets the text next to a message's tool calls, if it has any. */
function setText(message: GenericMessage, text: string): void {
  if (text === "") {
    delete message.content;
  } else {
    message.content = text;
  }
}

export class OllamaResponseConverter {
  async toGeneric(
    response: unknown,
    context: ConversionContext,
  ): Promise<GenericLLMResponse> {
    await Promise.resolve();
    logTransformation(
      context,
      "ollama_response_to_generic",
      "Converting Ollama response to generic format",
    );

    if (!isRecord(response)) {
      throw new Error("Invalid Ollama response: must be an object");
    }

    const ollamaResp = response as Partial<OllamaResponseFields>;

    const responseContent =
      typeof ollamaResp.message?.content === "string"
        ? ollamaResp.message.content
        : typeof ollamaResp.response === "string"
          ? ollamaResp.response
          : "";

    const genericResponse: GenericLLMResponse = {
      id: generateId("ollama"),
      object: "chat.completion",
      created: parseOllamaTimestamp(ollamaResp.created_at),
      model:
        typeof ollamaResp.model === "string" ? ollamaResp.model : "unknown",
      provider: "ollama",

      choices: [
        {
          index: 0,
          message: {
            role:
              ollamaResp.message?.role === "system" ||
              ollamaResp.message?.role === "user" ||
              ollamaResp.message?.role === "assistant"
                ? ollamaResp.message.role
                : "assistant",
            content: responseContent,
            ...(typeof ollamaResp.message?.thinking === "string" &&
              ollamaResp.message.thinking !== "" && {
                reasoning_content: ollamaResp.message.thinking,
              }),
          },
          finishReason: finishFromDone(ollamaResp),
        },
      ],

      usage: {
        promptTokens:
          typeof ollamaResp.prompt_eval_count === "number"
            ? ollamaResp.prompt_eval_count
            : 0,
        completionTokens:
          typeof ollamaResp.eval_count === "number" ? ollamaResp.eval_count : 0,
        totalTokens:
          (typeof ollamaResp.prompt_eval_count === "number"
            ? ollamaResp.prompt_eval_count
            : 0) +
          (typeof ollamaResp.eval_count === "number"
            ? ollamaResp.eval_count
            : 0),
      },
    };

    const messageToolCalls = isRecord(ollamaResp.message)
      ? (ollamaResp.message as UnknownRecord)["tool_calls"]
      : undefined;
    const nativeToolCalls = normalizeOllamaToolCalls(
      (ollamaResp as UnknownRecord)["tool_calls"] ?? messageToolCalls,
    );

    const firstChoice = genericResponse.choices[0];

    if (nativeToolCalls.length > 0 && firstChoice) {
      firstChoice.message.tool_calls = nativeToolCalls.map(
        (call): GenericToolCall => ({
          id: typeof call.id === "string" ? call.id : generateId("toolcall"),
          type: "function",
          function: {
            name: call.name,
            arguments:
              typeof call.arguments === "string"
                ? call.arguments
                : JSON.stringify(call.arguments ?? {}),
          },
        }),
      );

      setText(firstChoice.message, responseContent);
      firstChoice.finishReason = "tool_calls";
      logTransformation(
        context,
        "ollama_response_native_tool_call",
        "Converted Ollama native tool_calls to generic format",
      );
    } else {
      const knownToolNames = Array.isArray(context.knownToolNames)
        ? context.knownToolNames
        : [];
      if (
        context.enableXMLToolParsing &&
        knownToolNames.length > 0 &&
        responseContent &&
        firstChoice
      ) {
        const extractedCalls = extractToolCallsUnified(
          responseContent,
          knownToolNames,
          context.toolSchemas,
        );
        if (extractedCalls.length > 0) {
          firstChoice.message.tool_calls = extractedCalls.map(
            (call): GenericToolCall => ({
              id: generateId("toolcall"),
              type: "function",
              function: {
                name: call.name,
                arguments:
                  typeof call.arguments === "string"
                    ? call.arguments
                    : JSON.stringify(call.arguments ?? {}),
              },
            }),
          );

          setText(
            firstChoice.message,
            textBeforeCalls(responseContent, knownToolNames),
          );
          firstChoice.finishReason = "tool_calls";
          logTransformation(
            context,
            "ollama_response_xml_tool_call",
            "Converted Ollama XML tool call to generic tool_calls",
          );
        }
      }
    }

    return genericResponse;
  }

  async fromGeneric(
    response: GenericLLMResponse,
    context: ConversionContext,
  ): Promise<unknown> {
    await Promise.resolve();
    logTransformation(
      context,
      "generic_response_to_ollama",
      "Converting generic response to Ollama format",
    );

    const choice = response.choices[0];
    const role = choice?.message.role ?? "assistant";
    const content = choice?.message.content ?? "";

    const ollamaResponse: Partial<OllamaResponseFields> = {
      model: response.model,
      created_at: new Date(response.created * 1000).toISOString(),
      message: {
        role:
          role === "system" || role === "user" || role === "assistant"
            ? role
            : "assistant",
        content:
          typeof content === "string" ? content : JSON.stringify(content),
        thinking: thinkingOf(choice?.message) ?? "",
      },
      done: true,
      done_reason: finishReasonOf(choice) === "length" ? "length" : "stop",
    };
    const toolCalls = choice?.message.tool_calls ?? [];
    if (toolCalls.length > 0 && ollamaResponse.message) {
      ollamaResponse.message.tool_calls = toolCalls.map((call, index) => ({
        id: call.id,
        function: {
          index,
          name: call.function.name,
          arguments: parseToolArguments(call.function.arguments),
        },
      }));
    }
    if (typeof content === "string") {
      ollamaResponse.response = content;
    } else if (content !== undefined) {
      ollamaResponse.response = JSON.stringify(content);
    }

    if (response.usage?.promptTokens !== undefined) {
      ollamaResponse.prompt_eval_count = response.usage.promptTokens;
    }
    if (response.usage?.completionTokens !== undefined) {
      ollamaResponse.eval_count = response.usage.completionTokens;
    }

    return ollamaResponse;
  }
}
