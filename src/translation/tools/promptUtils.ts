import { isRecord } from "../utils/typeGuards.js";

import {
  describeParameters,
  exampleArguments,
  exampleJson,
} from "./describeParameters.js";

import type {
  OpenAIFunction,
  OpenAITool,
  OpenAIMessage,
} from "../../types/index.js";
import type { GenericTool, ToolFormat } from "../types/index.js";

function normalizeGenericTools(tools: GenericTool[] = []): OpenAITool[] {
  if (!Array.isArray(tools) || tools.length === 0) {
    return [];
  }

  return tools
    .filter((tool): tool is GenericTool =>
      Boolean(tool?.type === "function" && tool.function?.name),
    )
    .map((tool) => {
      const rawParams = tool.function.parameters;
      let parameters: OpenAIFunction["parameters"] = {
        type: "object",
        properties: {},
      };

      if (isRecord(rawParams)) {
        const properties = (rawParams as Record<string, unknown>)["properties"];
        const required = (rawParams as Record<string, unknown>)["required"];
        const { $defs, definitions } = rawParams as Record<string, unknown>;

        parameters = {
          type: "object",
          properties: isRecord(properties)
            ? (properties as Record<string, unknown>)
            : {},
          ...(isRecord($defs) && { $defs }),
          ...(isRecord(definitions) && { definitions }),
        };

        if (Array.isArray(required)) {
          parameters = {
            ...parameters,
            required: [...required.map((item) => String(item))],
          };
        }
      }

      const openaiFunction: OpenAIFunction = {
        name: tool.function.name,
        parameters,
      };

      if (
        typeof tool.function.description === "string" &&
        tool.function.description.trim().length > 0
      ) {
        openaiFunction.description = tool.function.description;
      }

      return {
        type: "function",
        function: openaiFunction,
      } satisfies OpenAITool;
    });
}

export interface PromptOptions {
  format?: ToolFormat | undefined;
  /** Whether one reply may have several calls. */
  parallel?: boolean | undefined;
}

const definitionXml = ({ function: tool }: OpenAITool): string =>
  `  <tool_definition>
    <name>${tool.name}</name>
    <description>${tool.description ?? "No description"}</description>
    <parameters>
${describeParameters(tool.parameters)}
    </parameters>
  </tool_definition>`;

const definitionJson = ({ function: tool }: OpenAITool): string => {
  const { name, description, parameters } = tool;
  return JSON.stringify({ name, description, parameters });
};

const callXml = ({ function: { name, parameters } }: OpenAITool): string =>
  `  <${name}>
${exampleArguments(parameters)}
  </${name}>`;

const callJson = ({ function: { name, parameters } }: OpenAITool): string =>
  JSON.stringify({
    name,
    arguments: exampleJson(parameters, { ...parameters }),
  });

const WORDING = {
  xml: {
    rules: `- Call tools using strict XML syntax wrapped in <toolbridge_calls>
- NO Markdown code blocks
- NO JSON inside XML tags (unless explicitly requested)
- NO JSON for tool calls`,
    how: `Root element = tool name. Nested elements = parameters.
4. A list has one <item> element per entry. An object has one element per field.
5. Output RAW XML only.`,
    define: definitionXml,
    example: callXml,
    reminder:
      "<toolbridge_calls><tool_name><param>value</param></tool_name></toolbridge_calls>\nNO Markdown. RAW XML only.",
  },
  json: {
    rules: `- Call tools using strict JSON wrapped in <toolbridge_calls>
- Write calls in the reply itself, NEVER in your thinking
- NO Markdown code blocks
- NO XML inside the JSON (unless it is part of a value)`,
    how: `Each call is one JSON object with "name" and "arguments", on a line of its own.
4. The arguments follow the JSON schema of the tool.
5. Escape quotes, backslashes and line breaks inside strings.`,
    define: definitionJson,
    example: callJson,
    reminder:
      '<toolbridge_calls>{"name": "tool_name", "arguments": {"param": "value"}}</toolbridge_calls>\nNO Markdown. Strict JSON only.',
  },
};

/** Tells a model about its tools, and how to call them. */
function toolPrompt(
  tools: OpenAITool[],
  { format = "xml", parallel = true }: PromptOptions = {},
): string {
  if (tools.length === 0) {
    return "";
  }
  const { rules, how, define, example } = WORDING[format];
  const several = parallel
    ? " Calls that don't need each other's results go in the same block, one after another."
    : "";

  return `<tool_code>
You are an intelligent agent equipped with tools. You must use them to fulfill the user's request.

<strict_mode>
${rules}
</strict_mode>

<available_tools>
${tools.map(define).join("\n")}
</available_tools>

<instructions>
1. Analyze the request step-by-step.
2. If tool needed, wrap call in <toolbridge_calls>...</toolbridge_calls>${several}
3. ${how}
</instructions>

<examples>
<toolbridge_calls>
${tools
  .slice(0, parallel ? 2 : 1)
  .map(example)
  .join("\n")}
</toolbridge_calls>
</examples>
</tool_code>`;
}

function createToolReminderMessage(
  tools: OpenAITool[] = [],
  format: ToolFormat = "xml",
): string {
  if (tools.length === 0) {
    return "";
  }

  const toolNames = tools.map((t) => t.function.name).join(", ");

  return `REMINDER: Tools available: ${toolNames}.
STRICT FORMAT REQUIRED:
${WORDING[format].reminder}`;
}

function estimateTokenCount(message: OpenAIMessage): number {
  const content = message.content ?? "";
  if (content.length === 0) {
    return 0;
  }
  return Math.ceil(content.length / 4);
}

function needsToolReinjection(
  messages: OpenAIMessage[] = [],
  tokenCount = 0,
  messageCount = 0,
): boolean {
  if (messages.length === 0) {
    return false;
  }

  let msgCount = 0;
  let tokCount = 0;
  let foundSystemMsg = false;

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg) {
      continue;
    }

    if (msg.role === "system") {
      foundSystemMsg = true;
      break;
    }

    msgCount++;
    tokCount += estimateTokenCount(msg);
  }

  return !foundSystemMsg || msgCount >= messageCount || tokCount >= tokenCount;
}

export {
  createToolReminderMessage,
  estimateTokenCount,
  toolPrompt,
  normalizeGenericTools,
  needsToolReinjection,
};
