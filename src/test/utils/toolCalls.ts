import { CallDetector, findToolCalls } from "../../parsers/callDetector.js";

import type { ExtractedToolCall, ToolSchemas } from "../../types/index.js";

/** The first call in a whole reply. */
export const firstCall = (
  reply: string,
  toolNames: string[] = [],
  schemas?: ToolSchemas,
): ExtractedToolCall | null =>
  findToolCalls(reply, toolNames, schemas).calls[0] ?? null;

/** The calls in a reply that arrives in pieces of this size. */
export const streamedCalls = (
  reply: string,
  size: number,
  toolNames: string[],
  schemas?: ToolSchemas,
): ExtractedToolCall[] => {
  const detector = new CallDetector(toolNames, schemas);
  const calls: ExtractedToolCall[] = [];
  for (let at = 0; at < reply.length; at += size) {
    calls.push(...detector.add(reply.slice(at, at + size)).calls);
  }
  return [...calls, ...detector.finish().calls];
};

/** What the start of a reply is: a call of a tool, maybe one, or only text. */
export const startOf = (
  text: string,
  toolNames: string[],
): `call ${string}` | "maybe a call" | "text" => {
  const detector = new CallDetector(toolNames);
  const [call] = detector.add(text).calls;
  return call
    ? `call ${call.name}`
    : detector.isHolding
      ? "maybe a call"
      : "text";
};
