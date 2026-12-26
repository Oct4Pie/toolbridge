import { isRecord } from "../../translation/utils/typeGuards.js";

import type { OpenAIErrorDetails } from "../../types/toolbridge.js";

const has = (value: unknown): boolean => value !== undefined && value !== null;

/**
 * The details in a backend's error body, which it has in `error` or, as older
 * versions of vLLM do, at the top.
 */
export function openaiErrorDetails(body: unknown): OpenAIErrorDetails {
  let parsed = body;
  if (typeof body === "string") {
    try {
      parsed = JSON.parse(body);
    } catch {
      return {};
    }
  }
  if (!isRecord(parsed)) {
    return {};
  }
  const { type, param, code } = isRecord(parsed["error"])
    ? parsed["error"]
    : parsed;
  return { type, param, code };
}

function typeFor(status: number): string {
  if (status === 401) {
    return "authentication_error";
  }
  if (status === 429) {
    return "rate_limit_error";
  }
  return status >= 500 ? "server_error" : "invalid_request_error";
}

/** The body OpenAI clients expect for an error. */
export function openaiErrorBody(
  status: number,
  message: string,
  { type, param, code }: OpenAIErrorDetails = {},
): Record<string, unknown> {
  return {
    error: {
      message,
      type: has(type) ? type : typeFor(status),
      param: param ?? null,
      code: code ?? null,
    },
  };
}
