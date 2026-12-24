import { logger } from "../../../logging/index.js";
import {
  isRecord,
  isString,
  type UnknownRecord,
} from "../../../translation/utils/typeGuards.js";

export interface ToolTarget {
  kind: "function" | "custom";
  name: string;
  namespace?: string;
}

/** Chat tool name -> Responses tool it came from. */
export type ToolMap = Map<string, ToolTarget>;

const NAMESPACE_SEPARATOR = "__";

/** The chat name of a Responses tool. */
export function chatNameOf(
  tools: ToolMap,
  name: string,
  namespace?: string,
): string {
  for (const [chatName, target] of tools) {
    if (
      target.name === name &&
      (target.namespace ?? "") === (namespace ?? "")
    ) {
      return chatName;
    }
  }
  return namespace ? `${namespace}${NAMESPACE_SEPARATOR}${name}` : name;
}

/**
 * Adds a tool and returns its chat name. Different tools can give the same one,
 * such as `b__c` in `a` and `c` in `a__b`, so a number is added if needed.
 */
function addTool(tools: ToolMap, target: ToolTarget): string {
  const { name, namespace } = target;
  const base = chatNameOf(tools, name, namespace);
  let chatName = base;
  for (let count = 2; ; count++) {
    const taken = tools.get(chatName);
    if (!taken || (taken.name === name && taken.namespace === namespace)) {
      tools.set(chatName, target);
      return chatName;
    }
    chatName = `${base}_${count}`;
  }
}

function functionTool(
  tool: UnknownRecord,
  tools: ToolMap,
  namespace?: string,
): UnknownRecord {
  const name = String(tool["name"] ?? "");
  const chatName = addTool(tools, {
    kind: "function",
    name,
    ...(namespace ? { namespace } : {}),
  });
  const fn: UnknownRecord = {
    name: chatName,
    parameters: isRecord(tool["parameters"])
      ? tool["parameters"]
      : { type: "object", properties: {} },
  };
  if (isString(tool["description"])) {
    fn["description"] = tool["description"];
  }
  if (typeof tool["strict"] === "boolean") {
    fn["strict"] = tool["strict"];
  }
  return { type: "function", function: fn };
}

function customDescription(tool: UnknownRecord): string {
  const base = isString(tool["description"]) ? tool["description"] : "";
  const format = isRecord(tool["format"]) ? tool["format"] : {};
  if (format["type"] !== "grammar" || !isString(format["definition"])) {
    return base;
  }
  return `${base}\n\nPut the raw text in "input". It must match this ${String(format["syntax"] ?? "")} grammar:\n${format["definition"]}`;
}

function customTool(
  tool: UnknownRecord,
  tools: ToolMap,
  namespace?: string,
): UnknownRecord {
  const name = String(tool["name"] ?? "");
  const chatName = addTool(tools, {
    kind: "custom",
    name,
    ...(namespace ? { namespace } : {}),
  });
  return {
    type: "function",
    function: {
      name: chatName,
      description: customDescription(tool),
      parameters: {
        type: "object",
        properties: { input: { type: "string" } },
        required: ["input"],
      },
    },
  };
}

function convertTool(
  tool: unknown,
  tools: ToolMap,
  namespace?: string,
): UnknownRecord[] {
  if (!isRecord(tool)) {
    return [];
  }
  if (tool["type"] === "function") {
    return [functionTool(tool, tools, namespace)];
  }
  if (tool["type"] === "custom") {
    return [customTool(tool, tools, namespace)];
  }
  if (tool["type"] === "namespace" && Array.isArray(tool["tools"])) {
    const ns = String(tool["name"] ?? "");
    return tool["tools"].flatMap((inner) => convertTool(inner, tools, ns));
  }
  logger.warn(`[RESPONSES] Dropping unsupported tool ${String(tool["type"])}`);
  return [];
}

export function toChatTools(raw: unknown, tools: ToolMap): UnknownRecord[] {
  return Array.isArray(raw)
    ? raw.flatMap((tool) => convertTool(tool, tools))
    : [];
}

function toolName(tools: ToolMap, choice: UnknownRecord): string | undefined {
  if (!isString(choice["name"])) {
    return undefined;
  }
  const namespace = isString(choice["namespace"])
    ? choice["namespace"]
    : undefined;
  return chatNameOf(tools, choice["name"], namespace);
}

function allowedNames(tools: ToolMap, choice: UnknownRecord): Set<string> {
  const listed = Array.isArray(choice["tools"]) ? choice["tools"] : [];
  return new Set(
    listed
      .filter(isRecord)
      .map((tool) => toolName(tools, tool))
      .filter((name): name is string => name !== undefined),
  );
}

/** Returns the chat tool_choice, and narrows `chatTools` for allowed_tools. */
export function toChatToolChoice(
  choice: unknown,
  chatTools: UnknownRecord[],
  toolMap: ToolMap,
): { choice: unknown; tools: UnknownRecord[] } {
  if (isString(choice) || choice === undefined) {
    return { choice, tools: chatTools };
  }
  if (!isRecord(choice)) {
    return { choice: undefined, tools: chatTools };
  }
  const name = toolName(toolMap, choice);
  if ((choice["type"] === "function" || choice["type"] === "custom") && name) {
    return {
      choice: { type: "function", function: { name } },
      tools: chatTools,
    };
  }
  if (choice["type"] === "allowed_tools") {
    const names = allowedNames(toolMap, choice);
    const tools = chatTools.filter((tool) =>
      names.has(String((tool["function"] as UnknownRecord)["name"])),
    );
    return {
      choice: choice["mode"] === "required" ? "required" : "auto",
      tools,
    };
  }
  return { choice: "auto", tools: chatTools };
}
