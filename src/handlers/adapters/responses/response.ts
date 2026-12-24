import { randomUUID } from "node:crypto";

import {
  isRecord,
  isString,
  type UnknownRecord,
} from "../../../translation/utils/typeGuards.js";

import type { ToolMap } from "./tools.js";

export const STREAM_CUT_MESSAGE = "Backend stream ended unexpectedly";

export interface ResponseContext {
  id: string;
  createdAt: number;
  request: UnknownRecord;
  tools: ToolMap;
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

export function newContext(
  request: UnknownRecord,
  tools: ToolMap,
): ResponseContext {
  return {
    id: newId("resp"),
    createdAt: Math.floor(Date.now() / 1000),
    request,
    tools,
  };
}

function numberAt(record: unknown, key: string): number {
  return isRecord(record) && typeof record[key] === "number" ? record[key] : 0;
}

export function toUsage(usage: unknown): UnknownRecord {
  const input = numberAt(usage, "prompt_tokens");
  const output = numberAt(usage, "completion_tokens");
  const prompt = isRecord(usage) ? usage["prompt_tokens_details"] : undefined;
  const completion = isRecord(usage)
    ? usage["completion_tokens_details"]
    : undefined;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: numberAt(prompt, "cached_tokens") },
    output_tokens: output,
    output_tokens_details: {
      reasoning_tokens: numberAt(completion, "reasoning_tokens"),
    },
    total_tokens: numberAt(usage, "total_tokens") || input + output,
  };
}

export function statusFor(finishReason: unknown): {
  status: string;
  incomplete_details: UnknownRecord | null;
} {
  if (finishReason === "length") {
    return {
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
    };
  }
  if (finishReason === "content_filter") {
    return {
      status: "incomplete",
      incomplete_details: { reason: "content_filter" },
    };
  }
  return { status: "completed", incomplete_details: null };
}

function asRecord(value: unknown): UnknownRecord {
  return isRecord(value) ? value : {};
}

export function baseResponse(
  ctx: ResponseContext,
  status: string,
): UnknownRecord {
  const req = ctx.request;
  return {
    id: ctx.id,
    object: "response",
    created_at: ctx.createdAt,
    status,
    error: null,
    incomplete_details: null,
    instructions: req["instructions"] ?? null,
    model: req["model"],
    output: [],
    parallel_tool_calls: req["parallel_tool_calls"] ?? true,
    tool_choice: req["tool_choice"] ?? "auto",
    tools: Array.isArray(req["tools"]) ? req["tools"] : [],
    temperature: req["temperature"] ?? 1,
    top_p: req["top_p"] ?? 1,
    max_output_tokens: req["max_output_tokens"] ?? null,
    metadata: isRecord(req["metadata"]) ? req["metadata"] : {},
    previous_response_id: null,
    reasoning: { effort: null, summary: null, ...asRecord(req["reasoning"]) },
    text: { format: { type: "text" }, ...asRecord(req["text"]) },
    store: false,
    background: false,
    truncation: "disabled",
    service_tier: "default",
    access_programs: null,
    usage: null,
    user: null,
  };
}

function customInput(args: string): string {
  try {
    const parsed: unknown = JSON.parse(args);
    if (isRecord(parsed) && isString(parsed["input"])) {
      return parsed["input"];
    }
  } catch {
    // the model sent raw text instead of JSON
  }
  return args;
}

/** Builds a function_call or custom_tool_call item for a chat tool call. */
export function toolItem(
  ctx: ResponseContext,
  call: { id?: string; name: string; arguments: string },
  status = "completed",
): UnknownRecord {
  const target = ctx.tools.get(call.name);
  const callId =
    call.id !== undefined && call.id !== "" ? call.id : newId("call");
  const namespace = target?.namespace ? { namespace: target.namespace } : {};
  if (target?.kind === "custom") {
    return {
      type: "custom_tool_call",
      id: newId("ctc"),
      call_id: callId,
      name: target.name,
      input: customInput(call.arguments),
      status,
      ...namespace,
    };
  }
  return {
    type: "function_call",
    id: newId("fc"),
    call_id: callId,
    name: target?.name ?? call.name,
    arguments: call.arguments,
    status,
    ...namespace,
  };
}

export function textPart(text: string): UnknownRecord {
  return { type: "output_text", text, annotations: [], logprobs: [] };
}

export function refusalPart(refusal: string): UnknownRecord {
  return { type: "refusal", refusal };
}

export function messageItem(
  id: string,
  content: UnknownRecord[],
  status = "completed",
): UnknownRecord {
  return { id, type: "message", role: "assistant", status, content };
}

export function reasoningItem(id: string, text: string): UnknownRecord {
  return {
    id,
    type: "reasoning",
    summary: [],
    content: [{ type: "reasoning_text", text }],
  };
}

export function reasoningOf(source: unknown): string | undefined {
  if (!isRecord(source)) {
    return undefined;
  }
  for (const key of ["reasoning_content", "reasoning"]) {
    if (isString(source[key]) && source[key] !== "") {
      return source[key];
    }
  }
  return undefined;
}

export function callKey(call: UnknownRecord, position: number): string {
  if (typeof call["index"] === "number") {
    return `i${call["index"]}`;
  }
  return isString(call["id"]) ? `id${call["id"]}` : `p${position}`;
}

export function streamErrorOf(value: unknown): {
  message: string;
  code: string | null;
} {
  if (isString(value)) {
    return { message: value, code: null };
  }
  const error = isRecord(value) ? value : {};
  return {
    message: isString(error["message"])
      ? error["message"]
      : "Upstream stream failed",
    code: isString(error["code"]) ? error["code"] : null,
  };
}
