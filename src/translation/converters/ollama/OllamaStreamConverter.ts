import { extractToolCallUnified } from "../../../parsers/xml/index.js";
import {
  isRecord,
  isGenericMessageRole,
  type UnknownRecord,
} from "../../utils/typeGuards.js";
import { logTransformation } from "../base.js";

import {
  generateId,
  normalizeOllamaToolCalls,
  parseOllamaTimestamp,
} from "./OllamaHelpers.js";

import type { OllamaStreamChunkFields } from "../../../types/ollama.js";
import type {
  GenericStreamChunk,
  GenericUsage,
  ConversionContext,
} from "../../types/index.js";

function chunkThinking(chunk: Partial<OllamaStreamChunkFields>): string {
  const value =
    chunk.message?.thinking ?? (chunk as UnknownRecord)["thinking"] ?? "";
  return typeof value === "string" ? value : "";
}

function doneFinishReason(
  chunk: Partial<OllamaStreamChunkFields>,
): "stop" | "length" | null {
  if (chunk.done !== true) {
    return null;
  }
  return chunk.done_reason === "length" ? "length" : "stop";
}

// Only the last chunk ends the reply: more calls can follow the first one.
function endWithToolCalls(chunk: Pick<GenericStreamChunk, "choices">): void {
  const choice = chunk.choices[0];
  if (choice?.finishReason === "stop") {
    choice.finishReason = "tool_calls";
  }
}

export class OllamaStreamConverter {
  async chunkToGeneric(
    chunk: unknown,
    context: ConversionContext,
  ): Promise<GenericStreamChunk | null> {
    await Promise.resolve();

    if (!isRecord(chunk)) {
      return null;
    }

    const ollamaChunk = chunk as Partial<OllamaStreamChunkFields>;
    const thinking = chunkThinking(ollamaChunk);

    const usage =
      ollamaChunk.done === true
        ? {
            promptTokens:
              typeof ollamaChunk.prompt_eval_count === "number"
                ? ollamaChunk.prompt_eval_count
                : 0,
            completionTokens:
              typeof ollamaChunk.eval_count === "number"
                ? ollamaChunk.eval_count
                : 0,
            totalTokens:
              (typeof ollamaChunk.prompt_eval_count === "number"
                ? ollamaChunk.prompt_eval_count
                : 0) +
              (typeof ollamaChunk.eval_count === "number"
                ? ollamaChunk.eval_count
                : 0),
          }
        : undefined;

    const role = isGenericMessageRole(ollamaChunk.message?.role)
      ? ollamaChunk.message?.role
      : ollamaChunk.choices?.[0]?.delta &&
          isGenericMessageRole(ollamaChunk.choices[0].delta.role)
        ? ollamaChunk.choices[0].delta.role
        : undefined;

    const genericChunk: Omit<GenericStreamChunk, "usage"> & {
      usage?: GenericUsage;
    } = {
      id: generateId("ollama"),
      object: "chat.completion.chunk",
      created: parseOllamaTimestamp(ollamaChunk.created_at),
      model:
        typeof ollamaChunk.model === "string" ? ollamaChunk.model : "unknown",
      provider: "ollama",

      choices: [
        {
          index: 0,
          delta: {
            ...(role && { role }),
            ...(typeof ollamaChunk.message?.content === "string"
              ? { content: ollamaChunk.message.content }
              : typeof ollamaChunk.response === "string"
                ? { content: ollamaChunk.response }
                : ollamaChunk.choices?.[0]?.delta?.content !== undefined
                  ? { content: ollamaChunk.choices[0].delta.content }
                  : {}),
            ...(thinking !== "" && { reasoning_content: thinking }),
          },
          finishReason: doneFinishReason(ollamaChunk),
        },
      ],
    };

    if (usage !== undefined) {
      genericChunk.usage = usage;
    }

    const responseContent =
      typeof ollamaChunk.message?.content === "string"
        ? ollamaChunk.message.content
        : typeof ollamaChunk.response === "string"
          ? ollamaChunk.response
          : (ollamaChunk.choices?.[0]?.delta?.content ?? "");

    const messageToolCalls = isRecord(ollamaChunk.message)
      ? (ollamaChunk.message as UnknownRecord)["tool_calls"]
      : undefined;
    const nativeToolCalls = normalizeOllamaToolCalls(
      (ollamaChunk as UnknownRecord)["tool_calls"] ?? messageToolCalls,
    );

    if (nativeToolCalls.length > 0) {
      const delta = genericChunk.choices[0]?.delta;
      if (delta) {
        if (!delta.content) {
          delete delta.content;
        }
        delta.tool_calls = nativeToolCalls.map((call, index) => ({
          index,
          id: typeof call.id === "string" ? call.id : generateId("toolcall"),
          type: "function",
          function: {
            name: call.name,
            arguments:
              typeof call.arguments === "string"
                ? call.arguments
                : JSON.stringify(call.arguments ?? {}),
          },
        }));
        delta.role = "assistant";
      }

      endWithToolCalls(genericChunk);

      logTransformation(
        context,
        "ollama_chunk_native_tool_call",
        "Converted Ollama native tool_calls stream chunk",
      );
    } else {
      const knownToolNames = Array.isArray(context.knownToolNames)
        ? context.knownToolNames
        : [];
      if (
        context.enableXMLToolParsing &&
        knownToolNames.length > 0 &&
        responseContent
      ) {
        const extracted = extractToolCallUnified(
          responseContent,
          knownToolNames,
          context.toolSchemas,
        );
        if (extracted?.name) {
          const toolCallId = generateId("toolcall");
          const delta = genericChunk.choices[0]?.delta;
          if (delta) {
            delete delta.content;
            delta.tool_calls = [
              {
                index: 0,
                id: toolCallId,
                type: "function",
                function: {
                  name: extracted.name,
                  arguments:
                    typeof extracted.arguments === "string"
                      ? extracted.arguments
                      : JSON.stringify(extracted.arguments ?? {}),
                },
              },
            ];
            delta.role = "assistant";
          }

          endWithToolCalls(genericChunk);

          logTransformation(
            context,
            "ollama_chunk_xml_tool_call",
            "Converted Ollama XML chunk to generic tool_calls",
          );
        }
      }
    }

    logTransformation(
      context,
      "ollama_chunk_to_generic",
      "Converted Ollama chunk to generic format",
    );
    return genericChunk;
  }

  async chunkFromGeneric(
    chunk: GenericStreamChunk,
    context: ConversionContext,
  ): Promise<unknown> {
    await Promise.resolve();
    logTransformation(
      context,
      "generic_chunk_to_ollama",
      "Converting generic chunk to Ollama format",
    );

    const choice = chunk.choices[0];
    const isLastChunk =
      choice?.finishReason !== null && choice?.finishReason !== undefined;

    const ollamaChunk: Record<string, unknown> = {
      model: chunk.model,
      created_at: new Date(chunk.created * 1000).toISOString(),
      done: isLastChunk,
    };

    const thinking = choice?.delta.reasoning_content;
    if (
      choice !== undefined &&
      (choice.delta.content !== undefined ||
        choice.delta.role !== undefined ||
        thinking !== undefined)
    ) {
      ollamaChunk["message"] = {
        role: choice.delta.role ?? "assistant",
        content: choice.delta.content ?? "",
        ...(thinking !== undefined && { thinking }),
      };
    }
    if (choice?.delta.content !== undefined && choice.delta.content !== null) {
      ollamaChunk["response"] = choice.delta.content;
    }
    if (isLastChunk) {
      ollamaChunk["done_reason"] =
        choice.finishReason === "length" ? "length" : "stop";
    }

    if (chunk.usage !== undefined) {
      ollamaChunk["eval_count"] = chunk.usage.completionTokens;
      ollamaChunk["prompt_eval_count"] = chunk.usage.promptTokens;
    }

    return ollamaChunk;
  }
}
