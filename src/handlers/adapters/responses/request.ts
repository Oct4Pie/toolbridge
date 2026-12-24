import {
  isRecord,
  isString,
  type UnknownRecord,
} from "../../../translation/utils/typeGuards.js";

import { ResponsesRequestError } from "./errors.js";
import { toChatMessages } from "./messages.js";
import { toChatToolChoice, toChatTools, type ToolMap } from "./tools.js";

export { ResponsesRequestError };

export interface ChatConversion {
  body: UnknownRecord;
  tools: ToolMap;
}

function responseFormat(text: unknown): UnknownRecord | undefined {
  const format = isRecord(text) ? text["format"] : undefined;
  if (!isRecord(format)) {
    return undefined;
  }
  if (format["type"] === "json_object") {
    return { type: "json_object" };
  }
  if (format["type"] !== "json_schema") {
    return undefined;
  }
  const { type: _type, ...schema } = format;
  return { type: "json_schema", json_schema: schema };
}

function copyOptions(body: UnknownRecord, chat: UnknownRecord): void {
  for (const key of ["temperature", "top_p", "parallel_tool_calls"]) {
    if (body[key] !== undefined && body[key] !== null) {
      chat[key] = body[key];
    }
  }
  if (typeof body["max_output_tokens"] === "number") {
    chat["max_completion_tokens"] = body["max_output_tokens"];
  }
  const reasoning = isRecord(body["reasoning"]) ? body["reasoning"] : {};
  if (isString(reasoning["effort"])) {
    chat["reasoning_effort"] = reasoning["effort"];
  }
  const text = isRecord(body["text"]) ? body["text"] : {};
  if (isString(text["verbosity"])) {
    chat["verbosity"] = text["verbosity"];
  }
  const format = responseFormat(text);
  if (format) {
    chat["response_format"] = format;
  }
}

function rejectStateful(body: UnknownRecord): void {
  for (const key of ["previous_response_id", "conversation"]) {
    if (body[key] !== undefined && body[key] !== null) {
      throw new ResponsesRequestError(
        `${key} needs stored responses, which ToolBridge does not keep. Send the full input instead.`,
        key,
        "previous_response_not_found",
      );
    }
  }
}

export function toChatRequest(body: unknown): ChatConversion {
  if (!isRecord(body)) {
    throw new ResponsesRequestError("Request body must be a JSON object");
  }
  if (!isString(body["model"]) || body["model"].trim() === "") {
    throw new ResponsesRequestError("model is required", "model");
  }
  rejectStateful(body);
  const tools: ToolMap = new Map();
  const chatTools = toChatTools(body["tools"], tools);
  const chat: UnknownRecord = {
    model: body["model"],
    messages: toChatMessages(body["input"], body["instructions"], tools),
  };
  const selected = toChatToolChoice(body["tool_choice"], chatTools, tools);
  if (selected.tools.length > 0) {
    chat["tools"] = selected.tools;
    if (selected.choice !== undefined) {
      chat["tool_choice"] = selected.choice;
    }
  }
  copyOptions(body, chat);
  if (body["stream"] === true) {
    chat["stream"] = true;
    chat["stream_options"] = { include_usage: true };
  }
  return { body: chat, tools };
}
