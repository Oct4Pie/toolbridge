import { isRecord, type UnknownRecord } from "../../utils/typeGuards.js";

import type { OllamaMessage, OllamaRequest } from "../../../types/ollama.js";
import type {
  GenericLLMRequest,
  GenericMessage,
  GenericMessageContent,
  GenericTool,
  GenericToolCall,
  ConversionContext,
} from "../../types/index.js";

// Ollama takes text plus raw base64 images; remote image URLs cannot be forwarded
function splitContent(content: GenericMessage["content"]): {
  content: string;
  images: string[];
} {
  if (typeof content === "string") {
    return { content, images: [] };
  }
  if (!Array.isArray(content)) {
    return { content: "", images: [] };
  }

  const texts: string[] = [];
  const images: string[] = [];
  for (const part of content) {
    if (part.type === "text" && typeof part.text === "string") {
      texts.push(part.text);
    } else if (
      part.type === "image_url" &&
      typeof part.image_url?.url === "string"
    ) {
      const match = /^data:[^;,]*;base64,(.*)$/s.exec(part.image_url.url);
      if (match?.[1]) {
        images.push(match[1]);
      }
    }
  }
  return { content: texts.join("\n"), images };
}

const IMAGE_SIGNATURES: Array<[string, string]> = [
  ["iVBOR", "image/png"],
  ["/9j/", "image/jpeg"],
  ["R0lGOD", "image/gif"],
  ["UklGR", "image/webp"],
];

// Ollama sends bare base64; OpenAI wants data URLs
function toContentParts(text: string, images: unknown): GenericMessageContent {
  const encoded = Array.isArray(images)
    ? images.filter(
        (image): image is string => typeof image === "string" && image !== "",
      )
    : [];
  if (encoded.length === 0) {
    return text;
  }
  return [
    ...(text !== "" ? [{ type: "text" as const, text }] : []),
    ...encoded.map((data) => {
      const mime =
        IMAGE_SIGNATURES.find(([prefix]) => data.startsWith(prefix))?.[1] ??
        "image/png";
      return {
        type: "image_url" as const,
        image_url: { url: `data:${mime};base64,${data}` },
      };
    }),
  ];
}

function parseToolArguments(
  args: string | Record<string, unknown>,
): Record<string, unknown> {
  if (typeof args !== "string") {
    return args;
  }
  try {
    const parsed: unknown = args.trim() === "" ? {} : JSON.parse(args);
    return isRecord(parsed) ? parsed : { input: parsed };
  } catch {
    return { input: args };
  }
}

export class OllamaRequestConverter {
  async toGeneric(
    request: unknown,
    extractOllamaExtensions: (req: Partial<OllamaRequest>) => UnknownRecord,
    logTransformation: (
      ctx: ConversionContext,
      step: string,
      desc: string,
    ) => void,
    context: ConversionContext,
  ): Promise<GenericLLMRequest> {
    await Promise.resolve();
    logTransformation(
      context,
      "ollama_to_generic",
      "Converting Ollama request to generic format",
    );

    if (!isRecord(request)) {
      throw new Error("Invalid Ollama request: must be an object");
    }

    const ollamaReq = request as Partial<OllamaRequest>;

    let messages: OllamaMessage[] | undefined = ollamaReq.messages;
    if (!messages && typeof ollamaReq.prompt === "string") {
      messages = [
        {
          role: "user",
          content: ollamaReq.prompt,
          ...(Array.isArray(ollamaReq.images) && { images: ollamaReq.images }),
        },
      ];
      logTransformation(
        context,
        "ollama_prompt_to_messages",
        "Converted Ollama prompt to messages format",
      );
    }

    const genericRequest: GenericLLMRequest = {
      provider: "ollama",
      model: typeof ollamaReq.model === "string" ? ollamaReq.model : "",
      messages: this.convertMessagesToGeneric(messages),

      ...(typeof ollamaReq.options?.num_predict === "number" && {
        maxTokens: ollamaReq.options.num_predict,
      }),
      ...(typeof ollamaReq.options?.temperature === "number" && {
        temperature: ollamaReq.options.temperature,
      }),
      ...(typeof ollamaReq.options?.top_p === "number" && {
        topP: ollamaReq.options.top_p,
      }),
      ...(typeof ollamaReq.options?.top_k === "number" && {
        topK: ollamaReq.options.top_k,
      }),
      ...(typeof ollamaReq.options?.repeat_penalty === "number" && {
        repetitionPenalty: ollamaReq.options.repeat_penalty,
      }),
      ...(typeof ollamaReq.options?.seed === "number" && {
        seed: ollamaReq.options.seed,
      }),
      ...(ollamaReq.stop !== undefined && { stop: ollamaReq.stop }),

      ...(Array.isArray(ollamaReq.tools) &&
        ollamaReq.tools.length > 0 && {
          tools: ollamaReq.tools as GenericTool[],
        }),

      responseFormat: isRecord(ollamaReq.format)
        ? {
            type: "json_schema",
            json_schema: { name: "response", schema: ollamaReq.format },
          }
        : ollamaReq.format === "json"
          ? "json_object"
          : "text",

      ...(typeof ollamaReq.stream === "boolean" && {
        stream: ollamaReq.stream,
      }),

      extensions: {
        ollama: extractOllamaExtensions(ollamaReq),
      },
    };

    return genericRequest;
  }

  async fromGeneric(
    request: GenericLLMRequest,
    resolveModel: (model: string) => Promise<string>,
    logTransformation: (
      ctx: ConversionContext,
      step: string,
      desc: string,
    ) => void,
    context: ConversionContext,
  ): Promise<Partial<OllamaRequest>> {
    logTransformation(
      context,
      "generic_to_ollama",
      "Converting generic request to Ollama format",
    );

    const ollamaRequest: Partial<OllamaRequest> = {
      model: await resolveModel(request.model),
      messages: this.convertMessagesFromGeneric(request.messages),
      ...(request.stream !== undefined && { stream: request.stream }),
      ...(request.responseFormat === "json_object" && { format: "json" }),
      ...(isRecord(request.responseFormat) && {
        format: request.responseFormat.json_schema.schema,
      }),
    };

    const options: NonNullable<OllamaRequest["options"]> = {};

    if (typeof request.maxTokens === "number") {
      options.num_predict = request.maxTokens;
    }
    if (typeof request.temperature === "number") {
      options.temperature = request.temperature;
    }
    if (typeof request.topP === "number") {
      options.top_p = request.topP;
    }
    if (typeof request.topK === "number") {
      options.top_k = request.topK;
    }
    if (typeof request.repetitionPenalty === "number") {
      options.repeat_penalty = request.repetitionPenalty;
    }
    if (typeof request.seed === "number") {
      options.seed = request.seed;
    }
    if (typeof request.presencePenalty === "number") {
      options.presence_penalty = request.presencePenalty;
    }
    if (typeof request.frequencyPenalty === "number") {
      options.frequency_penalty = request.frequencyPenalty;
    }
    if (request.stop !== undefined) {
      options.stop = request.stop;
    }

    if (Object.keys(options).length > 0) {
      ollamaRequest.options = options;
    }

    if (isRecord(request.extensions) && isRecord(request.extensions.ollama)) {
      const ollama = request.extensions.ollama;
      const opts = ollamaRequest.options ?? {};

      if (typeof ollama.numCtx === "number") {
        opts.num_ctx = ollama.numCtx;
      }
      if (typeof ollama.numPredict === "number") {
        opts.num_predict = ollama.numPredict;
      }

      if (Object.keys(opts).length > 0) {
        ollamaRequest.options = opts;
      }

      if (
        typeof ollama.keepAlive === "string" ||
        typeof ollama.keepAlive === "number"
      ) {
        ollamaRequest.keep_alive = ollama.keepAlive;
      }
    }

    return ollamaRequest;
  }

  private convertMessagesToGeneric(messages: unknown): GenericMessage[] {
    if (!Array.isArray(messages)) {
      return [];
    }

    const result: GenericMessage[] = [];
    let openCalls: GenericToolCall[] = [];

    messages.forEach((msg: unknown, index) => {
      if (!isRecord(msg) || typeof msg["role"] !== "string") {
        return;
      }
      const role = msg["role"];
      const content = typeof msg["content"] === "string" ? msg["content"] : "";

      if (role === "assistant") {
        const toolCalls = this.toGenericToolCalls(msg["tool_calls"], index);
        if (toolCalls.length > 0) {
          openCalls = [...toolCalls];
          result.push({ role, content, tool_calls: toolCalls });
        } else {
          result.push({
            role,
            content: toContentParts(content, msg["images"]),
          });
        }
        return;
      }

      if (role === "tool") {
        const toolName =
          typeof msg["tool_name"] === "string"
            ? msg["tool_name"]
            : typeof msg["name"] === "string"
              ? msg["name"]
              : undefined;
        const explicitId =
          typeof msg["tool_call_id"] === "string"
            ? msg["tool_call_id"]
            : undefined;

        // Ollama results carry no id: pair with the oldest open call, preferring a name match
        let matchIndex =
          explicitId !== undefined
            ? openCalls.findIndex((call) => call.id === explicitId)
            : openCalls.findIndex((call) => call.function.name === toolName);
        if (matchIndex === -1 && explicitId === undefined) {
          matchIndex = openCalls.length > 0 ? 0 : -1;
        }
        const match =
          matchIndex === -1 ? undefined : openCalls.splice(matchIndex, 1)[0];

        const name = toolName ?? match?.function.name;
        result.push({
          role: "tool",
          content,
          tool_call_id: explicitId ?? match?.id ?? `call_${index}`,
          ...(name !== undefined && { name }),
        });
        return;
      }

      if (role === "system" || role === "user") {
        result.push({
          role,
          content:
            role === "user" ? toContentParts(content, msg["images"]) : content,
        });
      }
    });

    return result;
  }

  private toGenericToolCalls(
    raw: unknown,
    messageIndex: number,
  ): GenericToolCall[] {
    if (!Array.isArray(raw)) {
      return [];
    }

    const calls: GenericToolCall[] = [];
    raw.forEach((call: unknown, callIndex) => {
      if (
        !isRecord(call) ||
        !isRecord(call["function"]) ||
        typeof call["function"]["name"] !== "string"
      ) {
        return;
      }
      const fn = call["function"];
      const args = fn["arguments"];
      calls.push({
        // Position-based so the same history always yields the same ids
        id:
          typeof call["id"] === "string" && call["id"] !== ""
            ? call["id"]
            : `call_${messageIndex}_${callIndex}`,
        type: "function",
        function: {
          name: fn["name"] as string,
          arguments:
            typeof args === "string"
              ? args
              : JSON.stringify(isRecord(args) ? args : {}),
        },
      });
    });
    return calls;
  }

  private convertMessagesFromGeneric(
    messages: GenericMessage[],
  ): OllamaMessage[] {
    const namesById = new Map<string, string>();
    const result: OllamaMessage[] = [];

    for (const msg of messages) {
      const { content, images } = splitContent(msg.content);

      if (
        msg.role === "assistant" &&
        Array.isArray(msg.tool_calls) &&
        msg.tool_calls.length > 0
      ) {
        result.push({
          role: "assistant",
          content,
          tool_calls: msg.tool_calls.map((call) => {
            namesById.set(call.id, call.function.name);
            return {
              id: call.id,
              function: {
                name: call.function.name,
                arguments: parseToolArguments(call.function.arguments),
              },
            };
          }),
        });
        continue;
      }

      if (msg.role === "tool" || msg.role === "function") {
        const name =
          msg.name ??
          (msg.tool_call_id !== undefined
            ? namesById.get(msg.tool_call_id)
            : undefined);
        result.push({
          role: "tool",
          content,
          ...(name !== undefined && { tool_name: name }),
        });
        continue;
      }

      result.push({
        role: msg.role,
        content,
        ...(images.length > 0 && { images }),
      });
    }

    return result;
  }
}
