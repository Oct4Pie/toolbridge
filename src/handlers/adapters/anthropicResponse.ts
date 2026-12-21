import { randomBytes } from "node:crypto";

import {
  isRecord,
  type UnknownRecord,
} from "../../translation/utils/typeGuards.js";

const ERROR_TYPES: Record<number, string> = {
  400: "invalid_request_error",
  401: "authentication_error",
  402: "billing_error",
  403: "permission_error",
  404: "not_found_error",
  409: "conflict_error",
  413: "request_too_large",
  429: "rate_limit_error",
  504: "timeout_error",
  529: "overloaded_error",
};

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

export function toolUseId(id: unknown): string {
  const clean =
    typeof id === "string" ? id.replace(/[^a-zA-Z0-9_-]/g, "_") : "";
  return clean || newId("toolu");
}

export function errorType(status: number): string {
  return (
    ERROR_TYPES[status] ??
    (status >= 500 ? "api_error" : "invalid_request_error")
  );
}

export function errorMessage(body: unknown): string {
  if (!isRecord(body)) {
    return typeof body === "string" && body ? body : "Request failed";
  }
  const error = body["error"];
  if (isRecord(error) && typeof error["message"] === "string") {
    return error["message"];
  }
  if (typeof body["message"] === "string") {
    return body["message"];
  }
  return typeof error === "string" ? error : "Request failed";
}

export function anthropicError(status: number, body: unknown): UnknownRecord {
  return {
    type: "error",
    error: { type: errorType(status), message: errorMessage(body) },
    request_id: newId("req"),
  };
}

export function stopReason(finish: unknown, sawTools: boolean): string {
  switch (finish) {
    case "length":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    case "tool_calls":
    case "function_call":
      return "tool_use";
    default:
      return sawTools ? "tool_use" : "end_turn";
  }
}

export function parseInput(args: unknown): UnknownRecord {
  if (isRecord(args)) {
    return args;
  }
  try {
    const parsed: unknown = JSON.parse(String(args ?? "{}"));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
}

export function usageFrom(usage: unknown, inputEstimate: number): Usage {
  const record = isRecord(usage) ? usage : {};
  const input = record["prompt_tokens"];
  const output = record["completion_tokens"];
  return {
    input_tokens: typeof input === "number" ? input : inputEstimate,
    output_tokens: typeof output === "number" ? output : 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };
}

function contentBlocks(message: UnknownRecord): UnknownRecord[] {
  const content: UnknownRecord[] = [];
  if (typeof message["content"] === "string" && message["content"] !== "") {
    content.push({ type: "text", text: message["content"] });
  }
  const calls = Array.isArray(message["tool_calls"])
    ? message["tool_calls"]
    : [];
  for (const call of calls.filter(isRecord)) {
    const fn = isRecord(call["function"]) ? call["function"] : {};
    content.push({
      type: "tool_use",
      id: toolUseId(call["id"]),
      name: String(fn["name"] ?? ""),
      input: parseInput(fn["arguments"]),
    });
  }
  return content;
}

/** Converts a Chat Completions response into an Anthropic Message. */
export function toMessage(
  completion: unknown,
  model: string,
  inputEstimate: number,
): UnknownRecord {
  const record = isRecord(completion) ? completion : {};
  const choices = Array.isArray(record["choices"]) ? record["choices"] : [];
  const choice = isRecord(choices[0]) ? choices[0] : {};
  const message = isRecord(choice["message"]) ? choice["message"] : {};
  const content = contentBlocks(message);
  return {
    id: newId("msg"),
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: stopReason(
      choice["finish_reason"],
      content.some((block) => block["type"] === "tool_use"),
    ),
    stop_sequence: null,
    usage: usageFrom(record["usage"], inputEstimate),
  };
}
