import {
  isRecord,
  type UnknownRecord,
} from "../../translation/utils/typeGuards.js";

import { reasoningOf } from "./responses/response.js";

type ThinkingOf = (source: unknown) => string | undefined;

/** Reads the model's thinking, if the request asks for its text. */
export function thinkingFor(request: UnknownRecord): ThinkingOf {
  const thinking = isRecord(request["thinking"]) ? request["thinking"] : {};
  const isOn =
    thinking["type"] === "adaptive" || thinking["type"] === "enabled";
  // With the other values, clients don't expect the text of the thinking.
  const isShown = (thinking["display"] ?? "summarized") === "summarized";
  return isOn && isShown ? reasoningOf : () => undefined;
}

/**
 * Puts the thinking of a Chat Completions response first in its message. The
 * signature is empty, since only Claude's own thinking has one.
 */
export function withThinking(
  message: UnknownRecord,
  completion: unknown,
  thinkingOf: ThinkingOf,
): UnknownRecord {
  const choices = isRecord(completion) ? completion["choices"] : undefined;
  const choice: unknown = Array.isArray(choices) ? choices[0] : undefined;
  const thinking = isRecord(choice) ? thinkingOf(choice["message"]) : undefined;
  const content = Array.isArray(message["content"]) ? message["content"] : [];
  return thinking
    ? {
        ...message,
        content: [{ type: "thinking", thinking, signature: "" }, ...content],
      }
    : message;
}
