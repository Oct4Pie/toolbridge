import { isRecord, type UnknownRecord } from "../translation/utils/typeGuards.js";

import type { Response } from "express";

/**
 * Rewrites the deprecated `functions` / `function_call` request fields as `tools` / `tool_choice`.
 * Returns true when the request used them, so the response can be mapped back.
 */
export function normalizeLegacyFunctions(body: UnknownRecord): boolean {
  const functions = body["functions"];
  if (!Array.isArray(functions) || functions.length === 0 || body["tools"] !== undefined) {
    return false;
  }

  body["tools"] = functions.map((fn: unknown) => ({ type: "function", function: fn }));
  const call = body["function_call"];
  if (body["tool_choice"] === undefined) {
    if (call === "none" || call === "auto") {
      body["tool_choice"] = call;
    } else if (isRecord(call) && typeof call["name"] === "string") {
      body["tool_choice"] = { type: "function", function: { name: call["name"] } };
    }
  }
  delete body["functions"];
  delete body["function_call"];
  return true;
}

// Legacy responses carry at most one call
function toFunctionCall(toolCalls: unknown): UnknownRecord | undefined {
  if (!Array.isArray(toolCalls)) {
    return undefined;
  }
  const first: unknown = toolCalls.find((call) => isRecord(call) && (call["index"] ?? 0) === 0);
  return isRecord(first) && isRecord(first["function"]) ? first["function"] : undefined;
}

function rewriteChoice(choice: unknown, key: "message" | "delta"): void {
  if (!isRecord(choice)) {
    return;
  }
  const target = choice[key];
  if (isRecord(target) && target["tool_calls"] !== undefined) {
    const fn = toFunctionCall(target["tool_calls"]);
    delete target["tool_calls"];
    if (fn) {
      target["function_call"] = fn;
    }
  }
  if (choice["finish_reason"] === "tool_calls") {
    choice["finish_reason"] = "function_call";
  }
}

export function toLegacyFunctionResponse<T>(response: T): T {
  if (isRecord(response) && Array.isArray(response["choices"])) {
    for (const choice of response["choices"]) {
      rewriteChoice(choice, "message");
    }
  }
  return response;
}

function rewriteEvent(event: string): string {
  const match = /^data: (.*)$/s.exec(event);
  if (!match?.[1] || match[1] === "[DONE]") {
    return event;
  }
  try {
    const chunk: unknown = JSON.parse(match[1]);
    if (!isRecord(chunk) || !Array.isArray(chunk["choices"])) {
      return event;
    }
    for (const choice of chunk["choices"]) {
      rewriteChoice(choice, "delta");
    }
    return `data: ${JSON.stringify(chunk)}`;
  } catch {
    return event;
  }
}

/** Rewrites SSE tool_call deltas written to `res` as function_call deltas. */
export function useLegacyFunctionStream(res: Response): void {
  const write = res.write.bind(res) as (chunk: string) => boolean;
  const end = res.end.bind(res) as (...args: unknown[]) => Response;
  let pending = "";

  res.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    pending += typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    const events = pending.split("\n\n");
    pending = events.pop() ?? "";
    const callback = rest.find((arg) => typeof arg === "function") as (() => void) | undefined;
    if (events.length === 0) {
      callback?.();
      return true;
    }
    const ok = write(events.map((event) => `${rewriteEvent(event)}\n\n`).join(""));
    callback?.();
    return ok;
  }) as Response["write"];

  res.end = ((...args: unknown[]): Response => {
    const [chunk] = args;
    if (typeof chunk === "string" || Buffer.isBuffer(chunk)) {
      pending += chunk.toString();
      args.shift();
    }
    if (pending !== "") {
      write(pending.split("\n\n").map(rewriteEvent).join("\n\n"));
      pending = "";
    }
    return end(...args);
  }) as Response["end"];
}
