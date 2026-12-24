import { parseSSEDataLine } from "../utils/http/sseUtils.js";

import { WireError } from "./failures.js";

import type { Call, Protocol } from "./probes.js";

type Json = Record<string, unknown>;
export const object = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const string = (value: unknown): string =>
  typeof value === "string" ? value : "";

export interface Observation {
  calls: Call[];
  text: string;
  reasoning: string;
  stop: string;
  complete: boolean;
  tokens: number;
  /** A call whose arguments have the wrong JSON type, whatever the model wrote. */
  fault?: string;
}

export function* events(raw: string): Generator<Json> {
  for (const frame of raw.replace(/\r\n?/g, "\n").split("\n\n")) {
    const lines = frame
      .split(/\r\n|\n|\r/)
      .map(parseSSEDataLine)
      .filter((line) => line !== null);
    const data = lines.join("\n");
    if (data === "[DONE]") {
      yield { type: "[DONE]" };
      return;
    }
    if (data) {
      yield object(JSON.parse(data));
    }
  }
}

function wireCall(
  node: Json,
  name = string(node["name"]),
  args = node["arguments"],
): Call {
  const call: Call = { name, args };
  if (typeof node["namespace"] === "string") {
    call.namespace = node["namespace"];
  }
  if (node["type"] === "custom_tool_call") {
    call.custom = true;
    call.args = node["input"];
  }
  return call;
}

/** Chat Completions and Responses send arguments as a string that holds JSON. */
function expectString(output: Observation, args: unknown) {
  if (args !== undefined && args !== null && typeof args !== "string") {
    output.fault = "function arguments are not encoded as a JSON string";
  }
}

function appendChatCall(
  calls: Map<number, Call>,
  entry: Json,
  position: number,
  stream: boolean,
) {
  const fn = object(entry["function"]);
  const index = typeof entry["index"] === "number" ? entry["index"] : position;
  const current = calls.get(index) ?? { name: "", args: "" };
  current.name += string(fn["name"]);
  if (fn["arguments"] !== undefined) {
    current.args =
      stream && typeof fn["arguments"] === "string"
        ? string(current.args) + fn["arguments"]
        : fn["arguments"];
  }
  calls.set(index, current);
}

function chat(frames: Iterable<Json>, stream: boolean, output: Observation) {
  const calls = new Map<number, Call>();
  for (const frame of frames) {
    if (frame["error"]) {
      throw new WireError(frame);
    }
    if (frame["type"] === "[DONE]") {
      output.complete = true;
    }
    const choice = object(list(frame["choices"])[0]);
    const message = object(choice[stream ? "delta" : "message"]);
    output.text += string(message["content"]);
    output.reasoning += string(
      message["reasoning_content"] ??
        message["reasoning"] ??
        message["thinking"],
    );
    output.stop = string(choice["finish_reason"]) || output.stop;
    const tokens = object(frame["usage"])["completion_tokens"];
    if (typeof tokens === "number") {
      output.tokens = tokens;
    }
    for (const [position, item] of list(message["tool_calls"]).entries()) {
      const entry = object(item);
      expectString(output, object(entry["function"])["arguments"]);
      appendChatCall(calls, entry, position, stream);
    }
  }
  output.calls = [...calls.values()];
}

function responseBody(body: Json, output: Observation) {
  output.stop = string(body["status"]);
  const tokens = object(body["usage"])["output_tokens"];
  if (typeof tokens === "number") {
    output.tokens = tokens;
  }
  for (const entry of list(body["output"]).map(object)) {
    switch (entry["type"]) {
      case "function_call":
      case "custom_tool_call":
        expectString(output, entry["arguments"]);
        output.calls.push(wireCall(entry));
        break;
      case "message":
        output.text += list(entry["content"])
          .map(object)
          .map((part) => string(part["text"]))
          .join("");
        break;
      case "reasoning":
        output.reasoning += list(entry["summary"])
          .concat(list(entry["content"]))
          .map(object)
          .map((part) => string(part["text"]))
          .join("");
        break;
    }
  }
}

function appendResponseItem(items: Map<number, Json>, frame: Json) {
  const index = Number(frame["output_index"]);
  const event = frame["type"];
  if (
    event === "response.output_item.added" ||
    event === "response.output_item.done"
  ) {
    items.set(index, object(frame["item"]));
  }
  if (
    event === "response.function_call_arguments.delta" ||
    event === "response.custom_tool_call_input.delta"
  ) {
    const key =
      event === "response.function_call_arguments.delta"
        ? "arguments"
        : "input";
    const item = items.get(index);
    if (item) {
      item[key] = string(item[key]) + string(frame["delta"]);
    }
  }
}

function responses(frames: Iterable<Json>, output: Observation) {
  const items = new Map<number, Json>();
  let terminal: Json | undefined;
  for (const frame of frames) {
    const event = frame["type"];
    if (event === "error" || event === "response.failed") {
      throw new WireError(frame);
    }
    if (event === "response.completed" || event === "response.incomplete") {
      output.complete = true;
      terminal = object(frame["response"]);
    }
    appendResponseItem(items, frame);
  }
  if (terminal) {
    // Some servers leave the final output empty, since they already streamed every item.
    const final = list(terminal["output"]);
    responseBody(
      { ...terminal, output: final.length ? final : [...items.values()] },
      output,
    );
  }
}

function appendMessageDelta(
  block: Json | undefined,
  partial: Map<number, string>,
  index: number,
  delta: Json,
) {
  if (block && delta["type"] === "text_delta") {
    block["text"] = string(block["text"]) + string(delta["text"]);
  }
  if (block && delta["type"] === "thinking_delta") {
    block["thinking"] = string(block["thinking"]) + string(delta["thinking"]);
  }
  if (delta["type"] === "input_json_delta") {
    partial.set(
      index,
      (partial.get(index) ?? "") + string(delta["partial_json"]),
    );
  }
}

function applyMessageBlocks(
  output: Observation,
  blocks: Map<number, Json>,
  partial: Map<number, string>,
) {
  for (const [index, block] of blocks) {
    switch (block["type"]) {
      case "tool_use":
        if (!partial.has(index) && typeof block["input"] === "string") {
          output.fault = "tool input is a string instead of a JSON object";
        }
        output.calls.push(
          wireCall(
            block,
            string(block["name"]),
            partial.get(index) ?? block["input"],
          ),
        );
        break;
      case "text":
        output.text += string(block["text"]);
        break;
      case "thinking":
        output.reasoning += string(block["thinking"]);
        break;
    }
  }
}

function messages(
  frames: Iterable<Json>,
  stream: boolean,
  output: Observation,
) {
  const blocks = new Map<number, Json>();
  const partial = new Map<number, string>();
  for (const frame of frames) {
    const event = frame["type"];
    const index = Number(frame["index"]);
    if (event === "error") {
      throw new WireError(frame);
    }
    if (!stream) {
      list(frame["content"]).forEach((block, position) =>
        blocks.set(position, object(block)),
      );
    }
    if (event === "content_block_start") {
      blocks.set(index, object(frame["content_block"]));
    }
    if (event === "content_block_delta") {
      appendMessageDelta(
        blocks.get(index),
        partial,
        index,
        object(frame["delta"]),
      );
    }
    if (event === "message_stop") {
      output.complete = true;
    }
    output.stop =
      string(frame["stop_reason"] ?? object(frame["delta"])["stop_reason"]) ||
      output.stop;
    const tokens = object(frame["usage"])["output_tokens"];
    if (typeof tokens === "number") {
      output.tokens = tokens;
    }
  }
  applyMessageBlocks(output, blocks, partial);
}

export function decode(
  protocol: Protocol,
  stream: boolean,
  raw: string,
): Observation {
  const output: Observation = {
    calls: [],
    text: "",
    reasoning: "",
    stop: "",
    complete: !stream,
    tokens: 0,
  };
  const body = stream ? undefined : object(JSON.parse(raw));
  const frames = body ? [body] : events(raw);
  if (protocol === "responses") {
    if (body) {
      responseBody(body, output);
    } else {
      responses(frames, output);
    }
  } else {
    ({ chat, messages })[protocol](frames, stream, output);
  }
  output.text = output.text.replace(
    /<(think|thinking)>([\s\S]*?)(?:<\/\1>|$)/gi,
    (_, _tag: string, thinking: string) => {
      output.reasoning += thinking;
      return "";
    },
  );
  return output;
}
