import {
  isRecord,
  isString,
  type UnknownRecord,
} from "../../../translation/utils/typeGuards.js";
import { replyText } from "../replyText.js";

import {
  baseResponse,
  messageItem,
  newId,
  reasoningItem,
  reasoningOf,
  refusalPart,
  statusFor,
  textPart,
  toolItem,
  toUsage,
  type ResponseContext,
} from "./response.js";

function messageContent(message: UnknownRecord): UnknownRecord[] {
  const { text, refusal } = replyText(message);
  return [
    ...(text ? [textPart(text)] : []),
    ...(refusal ? [refusalPart(refusal)] : []),
  ];
}

function toolItems(
  ctx: ResponseContext,
  message: UnknownRecord,
): UnknownRecord[] {
  const calls = Array.isArray(message["tool_calls"])
    ? message["tool_calls"]
    : [];
  return calls.filter(isRecord).map((call) => {
    const fn = isRecord(call["function"]) ? call["function"] : {};
    const args = fn["arguments"];
    return toolItem(ctx, {
      ...(isString(call["id"]) ? { id: call["id"] } : {}),
      name: String(fn["name"] ?? ""),
      arguments: isString(args) ? args : JSON.stringify(args ?? {}),
    });
  });
}

export function outputText(output: UnknownRecord[]): string {
  return output
    .filter((item) => item["type"] === "message")
    .flatMap((item) => item["content"] as UnknownRecord[])
    .filter((part) => part["type"] === "output_text")
    .map((part) => String(part["text"]))
    .join("");
}

/** Converts a non-streaming chat completion into a Responses object. */
export function fromChatCompletion(
  ctx: ResponseContext,
  completion: unknown,
): UnknownRecord {
  const choices =
    isRecord(completion) && Array.isArray(completion["choices"])
      ? completion["choices"]
      : [];
  const choice = isRecord(choices[0]) ? choices[0] : {};
  const message = isRecord(choice["message"]) ? choice["message"] : {};
  const output: UnknownRecord[] = [];
  const reasoning = reasoningOf(message);
  if (reasoning) {
    output.push(reasoningItem(newId("rs"), reasoning));
  }
  const content = messageContent(message);
  if (content.length > 0) {
    output.push(messageItem(newId("msg"), content));
  }
  output.push(...toolItems(ctx, message));
  const { status, incomplete_details } = statusFor(choice["finish_reason"]);
  const last = output.at(-1);
  if (last?.["status"]) {
    // Only what the model wrote last can be cut off.
    last["status"] = status;
  }
  return {
    ...baseResponse(ctx, status),
    completed_at: Math.floor(Date.now() / 1000),
    incomplete_details,
    output,
    output_text: outputText(output),
    usage: toUsage(isRecord(completion) ? completion["usage"] : undefined),
  };
}

function messageOf(body: unknown): string {
  if (isString(body)) {
    return body;
  }
  if (!isRecord(body)) {
    return "Request failed";
  }
  const error = body["error"];
  if (isRecord(error) && isString(error["message"])) {
    return error["message"];
  }
  for (const value of [body["message"], error]) {
    if (isString(value)) {
      return value;
    }
  }
  return "Request failed";
}

function errorType(status: number): string {
  if (status === 401) {
    return "authentication_error";
  }
  if (status === 429) {
    return "rate_limit_error";
  }
  return status >= 500 ? "server_error" : "invalid_request_error";
}

/** Normalizes any error body the chat path writes into OpenAI's shape. */
export interface ErrorBody {
  error: {
    message: string;
    type: string;
    param: string | null;
    code: string | null;
  };
}

export function toErrorBody(status: number, body: unknown): ErrorBody {
  const error = isRecord(body) && isRecord(body["error"]) ? body["error"] : {};
  return {
    error: {
      message: messageOf(body),
      type: isString(error["type"]) ? error["type"] : errorType(status),
      param: isString(error["param"]) ? error["param"] : null,
      code: isString(error["code"]) ? error["code"] : null,
    },
  };
}
