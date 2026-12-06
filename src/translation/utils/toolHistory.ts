import { isRecord } from "./typeGuards.js";

import type { GenericMessage, GenericToolCall } from "../types/index.js";

export function contentToText(content: GenericMessage["content"]): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part.type === "text" && typeof part.text === "string" ? part.text : "",
      )
      .filter((text) => text.length > 0)
      .join("\n");
  }
  return "";
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
}

function xmlText(value: string): string {
  if (!/[<&]/.test(value)) {
    return value;
  }
  return `<![CDATA[${value.replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;
}

function parseArguments(args: unknown): unknown {
  if (typeof args !== "string") {
    return args;
  }
  try {
    return args.trim() === "" ? {} : JSON.parse(args);
  } catch {
    return { input: args };
  }
}

function renderToolCallAsXML(toolCall: GenericToolCall): string {
  const { name } = toolCall.function;
  const args = parseArguments(toolCall.function.arguments);
  const params = isRecord(args)
    ? Object.entries(args).map(([key, value]) => {
        const text = typeof value === "string" ? value : JSON.stringify(value);
        return `    <${key}>${xmlText(text)}</${key}>`;
      })
    : [];

  const idAttr = toolCall.id ? ` id="${escapeAttribute(toolCall.id)}"` : "";
  return `  <${name}${idAttr}>\n${params.join("\n")}\n  </${name}>`;
}

function toToolCall(
  legacyCall: unknown,
  index: number,
): GenericToolCall | undefined {
  if (!isRecord(legacyCall) || typeof legacyCall["name"] !== "string") {
    return undefined;
  }
  const args = legacyCall["arguments"];
  return {
    id: `call_${index}`,
    type: "function",
    function: {
      name: legacyCall["name"],
      arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}),
    },
  };
}

/**
 * Rewrites legacy `function_call` / `role: "function"` history as tool_calls / tool messages.
 */
function normalizeLegacyFunctionHistory(
  messages: GenericMessage[],
): GenericMessage[] {
  const openCalls: GenericToolCall[] = [];

  return messages.map((message, index) => {
    const record = message as GenericMessage & { function_call?: unknown };
    const call =
      message.role === "assistant"
        ? toToolCall(record.function_call, index)
        : undefined;
    if (call) {
      const { function_call: _legacy, ...rest } = record;
      openCalls.push(call);
      return { ...rest, tool_calls: [...(rest.tool_calls ?? []), call] };
    }

    if (message.role === "function") {
      const matchIndex = openCalls.findIndex(
        (open) => open.function.name === message.name,
      );
      const match =
        matchIndex === -1 ? undefined : openCalls.splice(matchIndex, 1)[0];
      return {
        ...message,
        role: "tool",
        ...(match !== undefined &&
          message.tool_call_id === undefined && { tool_call_id: match.id }),
      };
    }

    return message;
  });
}

function assistantCallsAsText(
  message: GenericMessage,
  calls: GenericToolCall[],
): GenericMessage {
  const text = contentToText(message.content);
  const xml = `<toolbridge_calls>\n${calls.map(renderToolCallAsXML).join("\n")}\n</toolbridge_calls>`;
  const { tool_calls: _toolCalls, ...rest } = message;
  return { ...rest, content: text ? `${text}\n${xml}` : xml };
}

function toolResultAsText(
  message: GenericMessage,
  toolNamesById: Map<string, string>,
): string {
  const id = message.tool_call_id;
  const name =
    (id ? toolNamesById.get(id) : undefined) ?? message.name ?? "tool";
  const idAttr = id ? ` id="${escapeAttribute(id)}"` : "";
  return `<tool_result name="${escapeAttribute(name)}"${idAttr}>\n${xmlText(contentToText(message.content))}\n</tool_result>`;
}

function pushToolResult(result: GenericMessage[], block: string): void {
  const previous = result[result.length - 1];
  if (
    previous?.role === "user" &&
    typeof previous.content === "string" &&
    previous.content.startsWith("<tool_result")
  ) {
    previous.content = `${previous.content}\n${block}`;
  } else {
    result.push({ role: "user", content: block });
  }
}

/**
 * Rewrites assistant tool_calls and tool results as plain text for backends without native
 * tool support, which reject these fields.
 */
export function flattenToolHistory(messages: GenericMessage[]): {
  messages: GenericMessage[];
  changed: boolean;
} {
  const toolNamesById = new Map<string, string>();
  const result: GenericMessage[] = [];
  let changed = false;

  for (const message of normalizeLegacyFunctionHistory(messages)) {
    const calls =
      message.role === "assistant" ? (message.tool_calls ?? []) : [];
    if (calls.length > 0) {
      calls.forEach((call) => toolNamesById.set(call.id, call.function.name));
      result.push(assistantCallsAsText(message, calls));
      changed = true;
    } else if (message.role === "tool" || message.role === "function") {
      pushToolResult(result, toolResultAsText(message, toolNamesById));
      changed = true;
    } else {
      result.push(message);
    }
  }

  return { messages: result, changed };
}
