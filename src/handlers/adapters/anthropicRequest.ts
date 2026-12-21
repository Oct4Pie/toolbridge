import { logger } from "../../logging/index.js";
import {
  isRecord,
  type UnknownRecord,
} from "../../translation/utils/typeGuards.js";

type ChatPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

type ChatMessage = UnknownRecord & { role: string };

const BILLING_HEADER = "x-anthropic-billing-header";
const EFFORTS: Record<string, string> = {
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "high",
  max: "high",
};

export class MessagesRequestError extends Error {}

function blocks(content: unknown): UnknownRecord[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

function textOf(content: unknown): string {
  return blocks(content)
    .map((block) => (typeof block["text"] === "string" ? block["text"] : ""))
    .filter((text) => text !== "")
    .join("\n\n");
}

function systemText(system: unknown): string {
  return blocks(system)
    .filter(
      (block) =>
        typeof block["text"] === "string" &&
        !block["text"].startsWith(BILLING_HEADER),
    )
    .map((block) => block["text"] as string)
    .join("\n\n");
}

function imagePart(block: UnknownRecord): ChatPart | undefined {
  const source = isRecord(block["source"]) ? block["source"] : {};
  if (source["type"] === "base64") {
    const media = String(source["media_type"] ?? "image/png");
    return {
      type: "image_url",
      image_url: { url: `data:${media};base64,${String(source["data"])}` },
    };
  }
  if (source["type"] === "url" && typeof source["url"] === "string") {
    return { type: "image_url", image_url: { url: source["url"] } };
  }
  return undefined;
}

function documentPart(block: UnknownRecord): ChatPart {
  const source = isRecord(block["source"]) ? block["source"] : {};
  const title = typeof block["title"] === "string" ? `${block["title"]}\n` : "";
  if (source["type"] === "text" && typeof source["data"] === "string") {
    return { type: "text", text: title + source["data"] };
  }
  if (source["type"] === "content") {
    return { type: "text", text: title + textOf(source["content"]) };
  }
  return { type: "text", text: `[document omitted: ${title.trim() || "PDF"}]` };
}

function userPart(block: UnknownRecord): ChatPart | undefined {
  switch (block["type"]) {
    case "text":
      return { type: "text", text: String(block["text"] ?? "") };
    case "image":
      return imagePart(block);
    case "document":
      return documentPart(block);
    case "search_result":
      return { type: "text", text: textOf(block["content"]) };
    default:
      return undefined;
  }
}

function toolResultText(block: UnknownRecord): string {
  const content = block["content"];
  const text =
    typeof content === "string"
      ? content
      : blocks(content)
          .map((part) =>
            part["type"] === "image" ? "[image]" : String(part["text"] ?? ""),
          )
          .join("\n");
  return block["is_error"] === true ? `Error: ${text}` : text;
}

function userMessages(content: unknown): ChatMessage[] {
  const out: ChatMessage[] = [];
  const parts: ChatPart[] = [];
  for (const block of blocks(content)) {
    if (block["type"] === "tool_result") {
      out.push({
        role: "tool",
        tool_call_id: String(block["tool_use_id"] ?? ""),
        content: toolResultText(block),
      });
      continue;
    }
    const part = userPart(block);
    if (part) {
      parts.push(part);
    }
  }
  if (parts.length > 0) {
    const allText = parts.every((part) => part.type === "text");
    out.push({
      role: "user",
      content: allText
        ? parts
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("\n")
        : parts,
    });
  }
  return out;
}

function assistantMessage(content: unknown): ChatMessage {
  const list = blocks(content);
  const text = list
    .filter((block) => block["type"] === "text")
    .map((block) => String(block["text"] ?? ""))
    .join("");
  const toolCalls = list
    .filter((block) => block["type"] === "tool_use")
    .map((block) => ({
      id: String(block["id"] ?? ""),
      type: "function",
      function: {
        name: String(block["name"] ?? ""),
        arguments: JSON.stringify(block["input"] ?? {}),
      },
    }));
  return toolCalls.length > 0
    ? { role: "assistant", content: text || null, tool_calls: toolCalls }
    : { role: "assistant", content: text };
}

function convertMessages(body: UnknownRecord): ChatMessage[] {
  const out: ChatMessage[] = [];
  const system = systemText(body["system"]);
  if (system) {
    out.push({ role: "system", content: system });
  }
  for (const message of Array.isArray(body["messages"])
    ? body["messages"].filter(isRecord)
    : []) {
    if (message["role"] === "assistant") {
      out.push(assistantMessage(message["content"]));
    } else if (message["role"] === "system") {
      out.push({ role: "system", content: textOf(message["content"]) });
    } else {
      out.push(...userMessages(message["content"]));
    }
  }
  return out;
}

function isCustomTool(tool: UnknownRecord): boolean {
  return tool["type"] === undefined || tool["type"] === "custom";
}

function convertTools(tools: unknown): UnknownRecord[] | undefined {
  if (!Array.isArray(tools)) {
    return undefined;
  }
  const custom = tools.filter(isRecord).filter((tool) => {
    if (!isCustomTool(tool)) {
      logger.warn(
        `[MESSAGES] Dropping Anthropic tool type ${String(tool["type"])}`,
      );
      return false;
    }
    return true;
  });
  return custom.map((tool) => ({
    type: "function",
    function: {
      name: String(tool["name"] ?? ""),
      ...(typeof tool["description"] === "string"
        ? { description: tool["description"] }
        : {}),
      parameters: isRecord(tool["input_schema"])
        ? tool["input_schema"]
        : { type: "object", properties: {} },
    },
  }));
}

function convertToolChoice(choice: unknown): unknown {
  if (!isRecord(choice)) {
    return undefined;
  }
  switch (choice["type"]) {
    case "any":
      return "required";
    case "none":
      return "none";
    case "tool":
      return { type: "function", function: { name: String(choice["name"]) } };
    default:
      return "auto";
  }
}

function reasoningEffort(body: UnknownRecord): string | undefined {
  const config = isRecord(body["output_config"]) ? body["output_config"] : {};
  const effort = config["effort"];
  return typeof effort === "string" ? EFFORTS[effort] : undefined;
}

function responseFormat(body: UnknownRecord): UnknownRecord | undefined {
  const config = isRecord(body["output_config"]) ? body["output_config"] : {};
  const format = isRecord(config["format"])
    ? config["format"]
    : isRecord(body["output_format"])
      ? body["output_format"]
      : undefined;
  if (format?.["type"] !== "json_schema" || !isRecord(format["schema"])) {
    return undefined;
  }
  return {
    type: "json_schema",
    json_schema: { name: "output", schema: format["schema"] },
  };
}

function validate(body: UnknownRecord): void {
  if (typeof body["model"] !== "string" || body["model"].trim() === "") {
    throw new MessagesRequestError("model: Field required");
  }
  if (!Array.isArray(body["messages"]) || body["messages"].length === 0) {
    throw new MessagesRequestError("messages: Field required");
  }
}

function optional(entries: Record<string, unknown>): UnknownRecord {
  return Object.fromEntries(
    Object.entries(entries).filter(([, value]) => value !== undefined),
  );
}

/** Converts an Anthropic Messages request body to a Chat Completions body. */
export function toChatRequest(body: UnknownRecord): UnknownRecord {
  validate(body);
  const tools = convertTools(body["tools"]);
  const hasTools = tools !== undefined && tools.length > 0;
  const choice = isRecord(body["tool_choice"]) ? body["tool_choice"] : {};
  const stream = body["stream"] === true;
  return optional({
    model: body["model"],
    messages: convertMessages(body),
    max_completion_tokens: body["max_tokens"],
    stop: body["stop_sequences"],
    temperature: body["temperature"],
    top_p: body["top_p"],
    top_k: body["top_k"],
    stream,
    stream_options: stream ? { include_usage: true } : undefined,
    tools: hasTools ? tools : undefined,
    tool_choice: hasTools ? convertToolChoice(body["tool_choice"]) : undefined,
    parallel_tool_calls:
      hasTools && choice["disable_parallel_tool_use"] === true
        ? false
        : undefined,
    reasoning_effort: reasoningEffort(body),
    response_format: responseFormat(body),
  });
}

/** Rough token count for /v1/messages/count_tokens: four characters a token. */
export function estimateInputTokens(body: UnknownRecord): number {
  const text = JSON.stringify([
    body["system"],
    body["messages"],
    body["tools"],
  ]);
  return Math.max(1, Math.ceil(text.length / 4));
}
