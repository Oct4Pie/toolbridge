import { logger } from "../../../logging/index.js";
import { moveToolAttachments } from "../../../translation/utils/toolAttachments.js";
import {
  isRecord,
  isString,
  type UnknownRecord,
} from "../../../translation/utils/typeGuards.js";

import { ResponsesRequestError } from "./errors.js";
import { chatNameOf, type ToolMap } from "./tools.js";

type ChatMessage = UnknownRecord & { role: string };

function partText(part: unknown): string | undefined {
  if (isString(part)) {
    return part;
  }
  if (!isRecord(part)) {
    return undefined;
  }
  for (const key of ["text", "refusal"]) {
    if (isString(part[key])) {
      return part[key];
    }
  }
  return undefined;
}

function textOf(content: unknown): string {
  if (isString(content)) {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map(partText)
    .filter((text): text is string => text !== undefined)
    .join("\n");
}

function imagePart(part: UnknownRecord): UnknownRecord | undefined {
  if (!isString(part["image_url"])) {
    logger.warn("[RESPONSES] Dropping input_image without image_url");
    return undefined;
  }
  const detail = isString(part["detail"]) ? part["detail"] : undefined;
  return {
    type: "image_url",
    image_url: { url: part["image_url"], ...(detail ? { detail } : {}) },
  };
}

function filePart(part: UnknownRecord): UnknownRecord | undefined {
  const file: UnknownRecord = {};
  for (const key of ["file_id", "file_data", "filename"]) {
    if (isString(part[key])) {
      file[key] = part[key];
    }
  }
  if (file["file_id"] === undefined && file["file_data"] === undefined) {
    logger.warn("[RESPONSES] Dropping input_file without file_id or data");
    return undefined;
  }
  return { type: "file", file };
}

function contentPart(part: unknown): UnknownRecord | undefined {
  const text = partText(part);
  if (text !== undefined) {
    return { type: "text", text };
  }
  if (!isRecord(part)) {
    return undefined;
  }
  if (part["type"] === "input_image") {
    return imagePart(part);
  }
  if (part["type"] === "input_file") {
    return filePart(part);
  }
  logger.warn(`[RESPONSES] Dropping content part ${String(part["type"])}`);
  return undefined;
}

function userContent(content: unknown): unknown {
  if (!Array.isArray(content)) {
    return textOf(content);
  }
  const parts = content
    .map(contentPart)
    .filter((part): part is UnknownRecord => part !== undefined);
  return parts.every((part) => part["type"] === "text")
    ? parts.map((part) => part["text"]).join("\n")
    : parts;
}

function messageFromItem(item: UnknownRecord): ChatMessage {
  const role = isString(item["role"]) ? item["role"] : "user";
  if (role === "user") {
    return { role, content: userContent(item["content"]) };
  }
  return {
    role: role === "developer" ? "system" : role,
    content: textOf(item["content"]),
  };
}

function callFromItem(item: UnknownRecord, tools: ToolMap): UnknownRecord {
  const name = String(item["name"] ?? "");
  const args =
    item["type"] === "custom_tool_call"
      ? JSON.stringify({ input: String(item["input"] ?? "") })
      : String(item["arguments"] ?? "{}");
  const namespace = isString(item["namespace"]) ? item["namespace"] : undefined;
  return {
    id: String(item["call_id"] ?? item["id"] ?? ""),
    type: "function",
    function: { name: chatNameOf(tools, name, namespace), arguments: args },
  };
}

/** Text after a call belongs to the same turn, and can't stand before the result. */
function appendMessage(messages: ChatMessage[], message: ChatMessage): void {
  const last = messages.at(-1);
  if (message.role === "assistant" && last?.["tool_calls"]) {
    last["content"] =
      [last["content"], message["content"]].filter(Boolean).join("\n\n") ||
      null;
    return;
  }
  messages.push(message);
}

/** Chat APIs want a result right after the message with its call. */
function addResult(messages: ChatMessage[], result: ChatMessage): void {
  const hasCall = ({ tool_calls: calls }: UnknownRecord): boolean =>
    Array.isArray(calls) &&
    calls.some((c) => isRecord(c) && c["id"] === result["tool_call_id"]);
  let place = messages.length;
  while (place > 0 && !hasCall(messages[place - 1] ?? {})) {
    place--;
  }
  if (place === 0) {
    messages.push(result);
    return;
  }
  while (messages[place]?.role === "tool") {
    place++;
  }
  messages.splice(place, 0, result);
}

function appendCall(messages: ChatMessage[], call: UnknownRecord): void {
  const last = messages.at(-1);
  if (last?.role === "assistant") {
    const calls = Array.isArray(last["tool_calls"]) ? last["tool_calls"] : [];
    last["tool_calls"] = [...calls, call];
    if (last["content"] === "") {
      last["content"] = null;
    }
    return;
  }
  messages.push({ role: "assistant", content: null, tool_calls: [call] });
}

const DROPPED_ITEMS = new Set([
  "reasoning",
  "compaction",
  "compaction_trigger",
]);

function toolOutput(item: UnknownRecord): ChatMessage {
  return {
    role: "tool",
    tool_call_id: String(item["call_id"] ?? ""),
    content: userContent(item["output"]),
  };
}

const ITEM_HANDLERS: Record<
  string,
  (messages: ChatMessage[], item: UnknownRecord, tools: ToolMap) => void
> = {
  message: (messages, item) => appendMessage(messages, messageFromItem(item)),
  function_call: (messages, item, tools) =>
    appendCall(messages, callFromItem(item, tools)),
  custom_tool_call: (messages, item, tools) =>
    appendCall(messages, callFromItem(item, tools)),
  function_call_output: (messages, item) =>
    addResult(messages, toolOutput(item)),
  custom_tool_call_output: (messages, item) =>
    addResult(messages, toolOutput(item)),
  item_reference: () => {
    throw new ResponsesRequestError(
      "Item references need stored responses, which ToolBridge does not keep",
      "input",
    );
  },
};

function addItem(messages: ChatMessage[], item: unknown, tools: ToolMap): void {
  if (!isRecord(item)) {
    throw new ResponsesRequestError("Each input item must be an object");
  }
  const type = String(item["type"] ?? "message");
  const handler = ITEM_HANDLERS[type];
  if (handler) {
    handler(messages, item, tools);
  } else if (!DROPPED_ITEMS.has(type)) {
    logger.warn(`[RESPONSES] Dropping input item ${type}`);
  }
}

export function toChatMessages(
  input: unknown,
  instructions: unknown,
  tools: ToolMap,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (isString(instructions) && instructions !== "") {
    messages.push({ role: "system", content: instructions });
  }
  if (isString(input)) {
    messages.push({ role: "user", content: input });
  } else if (Array.isArray(input)) {
    input.forEach((item) => addItem(messages, item, tools));
  } else {
    throw new ResponsesRequestError("input must be a string or array", "input");
  }
  return moveToolAttachments(messages);
}
