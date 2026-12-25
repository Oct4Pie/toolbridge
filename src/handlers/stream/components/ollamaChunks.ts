import type {
  ExtractedToolCall,
  OllamaEndpoint,
} from "../../../types/index.js";

type Chunk = Record<string, unknown>;

const now = (): string => new Date().toISOString();

const toArguments = (
  args: ExtractedToolCall["arguments"],
): Record<string, unknown> => {
  if (typeof args !== "string") {
    return args;
  }
  try {
    const parsed: unknown = JSON.parse(args);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

export const ollamaTextChunk = (
  endpoint: OllamaEndpoint,
  model: string,
  text: string,
): Chunk =>
  endpoint === "chat"
    ? {
        model,
        created_at: now(),
        message: { role: "assistant", content: text },
        done: false,
      }
    : { model, created_at: now(), response: text, done: false };

export const ollamaToolCallChunk = (
  endpoint: OllamaEndpoint,
  model: string,
  calls: ExtractedToolCall[],
  firstIndex = 0,
): Chunk => {
  const stamp = Date.now();
  const toolCalls = calls.map((call, index) => ({
    id: `call_${stamp}_${firstIndex + index}`,
    function: {
      index: firstIndex + index,
      name: call.name,
      arguments: toArguments(call.arguments),
    },
  }));
  return endpoint === "chat"
    ? {
        model,
        created_at: now(),
        message: { role: "assistant", content: "", tool_calls: toolCalls },
        done: false,
      }
    : {
        model,
        created_at: now(),
        response: "",
        tool_calls: toolCalls,
        done: false,
      };
};

export const ollamaDoneChunk = (
  endpoint: OllamaEndpoint,
  model: string,
  extra: Chunk = {},
): Chunk => ({
  model,
  created_at: now(),
  ...(endpoint === "chat"
    ? { message: { role: "assistant", content: "" } }
    : { response: "" }),
  done_reason: "stop",
  ...extra,
  done: true,
});

export const toOllamaShape = (
  endpoint: OllamaEndpoint,
  chunk: Chunk,
): Chunk => {
  const { response, message, ...rest } = chunk;
  const messageRecord =
    message && typeof message === "object" ? (message as Chunk) : undefined;
  if (endpoint === "chat") {
    const content =
      typeof messageRecord?.["content"] === "string"
        ? messageRecord["content"]
        : typeof response === "string"
          ? response
          : "";
    return {
      ...rest,
      message: { role: "assistant", ...messageRecord, content },
    };
  }
  const text =
    typeof response === "string"
      ? response
      : typeof messageRecord?.["content"] === "string"
        ? messageRecord["content"]
        : "";
  const thinking = messageRecord?.["thinking"];
  const calls = messageRecord?.["tool_calls"];
  return {
    ...rest,
    response: text,
    ...(typeof thinking === "string" && thinking !== "" && { thinking }),
    ...(Array.isArray(calls) && calls.length > 0 && { tool_calls: calls }),
  };
};
