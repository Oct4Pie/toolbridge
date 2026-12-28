import {
  createToolReminderMessage,
  needsToolReinjection,
  normalizeGenericTools,
  toolPrompt,
} from "../tools/index.js";

import { contentToText, flattenToolHistory } from "./toolHistory.js";

import type { OpenAIMessage } from "../../types/openai.js";
import type {
  GenericLLMRequest,
  CompatibilityResult,
  ConversionContext,
  GenericMessage,
  GenericToolChoice,
} from "../types/index.js";

function stripNativeToolFields(
  request: GenericLLMRequest,
  toolChoice: GenericToolChoice | undefined,
  context: ConversionContext,
  logStep: (
    context: ConversionContext,
    step: string,
    description: string,
  ) => void,
): GenericLLMRequest {
  const sanitized: GenericLLMRequest = { ...request };

  if (sanitized.tools) {
    delete (sanitized as unknown as Record<string, unknown>)["tools"];
  }

  if (sanitized.toolChoice !== undefined) {
    delete (sanitized as unknown as Record<string, unknown>)["toolChoice"];
  }

  if (sanitized.parallelToolCalls !== undefined) {
    delete (sanitized as unknown as Record<string, unknown>)[
      "parallelToolCalls"
    ];
  }

  const openaiExtensions = sanitized.extensions?.openai;
  if (openaiExtensions && typeof openaiExtensions === "object") {
    const clone = { ...openaiExtensions } as Record<string, unknown>;
    if ("functionCall" in clone) {
      delete clone["functionCall"];
    }

    sanitized.extensions = {
      ...sanitized.extensions,
      openai: clone,
    };
  }

  logStep(
    context,
    "strip_native_tools",
    toolChoice === "none"
      ? "Removed native tool metadata (toolChoice=none) to honor passTools=false"
      : "Removed native tool metadata due to passTools=false configuration",
  );

  return sanitized;
}

const isToolResult = (message: GenericMessage | undefined): boolean =>
  message?.role === "tool" || message?.role === "function";

/** Before the last message, or before all the results of parallel calls. */
function reminderIndex(messages: GenericMessage[]): number {
  let index = messages.length - 1;
  while (isToolResult(messages[index]) && isToolResult(messages[index - 1])) {
    index--;
  }
  return index;
}

function insertToolReminder(
  messages: GenericMessage[],
  tools: NonNullable<GenericLLMRequest["tools"]>,
  context: ConversionContext,
  logStep: (
    context: ConversionContext,
    step: string,
    description: string,
  ) => void,
): void {
  const reinjection = context.toolReinjection;
  if (reinjection?.enabled !== true || messages.length < 2) {
    return;
  }
  const textMessages = messages.map((message) => ({
    role: message.role,
    content: contentToText(message.content),
  }));
  if (
    !needsToolReinjection(
      textMessages as OpenAIMessage[],
      reinjection.tokenCount,
      reinjection.messageCount,
    )
  ) {
    return;
  }
  const reminder = createToolReminderMessage(
    normalizeGenericTools(tools),
    context.toolFormat,
  );
  if (reminder === "") {
    return;
  }
  messages.splice(reminderIndex(messages), 0, {
    role: reinjection.type,
    content: reminder,
  });
  logStep(
    context,
    "tool_reinjection",
    `Inserted tool reminder as ${reinjection.type} message`,
  );
}

function buildToolChoiceDirective(
  toolChoice: GenericToolChoice | undefined,
): string {
  if (!toolChoice || toolChoice === "auto") {
    return "";
  }

  if (toolChoice === "required") {
    return "\nYou MUST decide on the most appropriate tool from the list above and emit a valid tool call before providing any final answer.";
  }

  if (
    typeof toolChoice === "object" &&
    toolChoice.type === "function" &&
    toolChoice.function?.name
  ) {
    return `\nYou MUST call the tool named "${toolChoice.function.name}" using the format described above before finalizing your response.`;
  }

  return "";
}

const ONE_CALL =
  "\nCall at most one tool in a reply, and wait for its result before you call another.";

function convertToolsToInstructions(tools: unknown[]): string {
  type ToolType = {
    function: { name: string; description?: string; parameters?: unknown };
  };
  const instructions = tools
    .map((tool) => {
      const func = (tool as ToolType).function;
      return `Function: ${func.name}\nDescription: ${func.description ?? "No description"}\nParameters: ${JSON.stringify(func.parameters ?? {})}`;
    })
    .join("\n\n");

  return `You have access to the following functions. When you need to use a function, respond with a JSON object containing the function name and parameters:\n\n${instructions}\n\nTo use a function, respond with: {"function": "function_name", "parameters": {...}}`;
}

type LogStep = (
  context: ConversionContext,
  step: string,
  description: string,
) => void;

function addToSystemMessage(
  messages: GenericMessage[],
  text: string,
  fallbackPrefix: string,
): "appended" | "inserted" {
  const systemIndex = messages.findIndex(
    (message) => message.role === "system",
  );
  const system = messages[systemIndex];
  if (!system) {
    messages.unshift({ role: "system", content: `${fallbackPrefix}${text}` });
    return "inserted";
  }
  const baseContent = contentToText(system.content);
  messages[systemIndex] = {
    ...system,
    content: baseContent ? `${baseContent}\n\n---\n\n${text}` : text,
  };
  return "appended";
}

function injectToolInstructions(
  messages: GenericMessage[],
  {
    tools,
    toolChoice,
    parallelToolCalls,
  }: Pick<GenericLLMRequest, "toolChoice" | "parallelToolCalls"> & {
    tools: NonNullable<GenericLLMRequest["tools"]>;
  },
  context: ConversionContext,
  logStep: LogStep,
): void {
  const parallel = parallelToolCalls !== false;
  const primaryInstructions = toolPrompt(normalizeGenericTools(tools), {
    format: context.toolFormat,
    parallel,
  });
  if (primaryInstructions.trim().length === 0) {
    return;
  }
  const exclusiveNotice =
    "\nIMPORTANT: The tools listed above are the ONLY tools you may use. Only return tool calls when you genuinely need tool assistance.";
  const oneCall = parallel ? "" : ONE_CALL;
  const instructionsBlock = `${primaryInstructions}${exclusiveNotice}${buildToolChoiceDirective(toolChoice)}${oneCall}`;
  addToSystemMessage(
    messages,
    instructionsBlock,
    "You are a helpful AI assistant. When a tool is needed, emit only the call, in the format described below. When no tool is required, respond normally.\n\n",
  );
  logStep(
    context,
    "inject_tool_instructions",
    "Injected tool instructions into request messages",
  );
  insertToolReminder(messages, tools, context, logStep);
}

function injectToolsDisabled(
  messages: GenericMessage[],
  context: ConversionContext,
  logStep: LogStep,
): void {
  const directive =
    "Tool usage is disabled for this request. Provide your answer directly without calling any tools or writing tool calls as text.";
  const outcome = addToSystemMessage(
    messages,
    directive,
    "You are a helpful AI assistant. ",
  );
  logStep(
    context,
    "tool_usage_disabled",
    outcome === "appended"
      ? "Added directive to avoid tool calls"
      : "Inserted system directive to avoid tool calls",
  );
}

function applyXmlToolMode(
  request: GenericLLMRequest,
  context: ConversionContext,
  logStep: LogStep,
): GenericLLMRequest {
  let transformed = request;
  const tools = Array.isArray(request.tools) ? request.tools : [];
  const toolChoice = request.toolChoice;

  if (tools.length > 0 || toolChoice === "none") {
    const messages = [...request.messages];
    if (toolChoice === "none") {
      injectToolsDisabled(messages, context, logStep);
    } else {
      injectToolInstructions(messages, { ...request, tools }, context, logStep);
    }
    transformed = stripNativeToolFields(
      { ...transformed, messages },
      toolChoice,
      context,
      logStep,
    );
  }

  const flattened = flattenToolHistory(
    transformed.messages,
    context.toolFormat,
  );
  if (flattened.changed) {
    transformed = { ...transformed, messages: flattened.messages };
    logStep(
      context,
      "flatten_tool_history",
      "Rewrote native tool call history as text for passTools=false",
    );
  }
  return transformed;
}

function applyCompatibilityTransformation(
  transformed: GenericLLMRequest,
  from: string,
  context: ConversionContext,
  logStep: LogStep,
): void {
  if (from === "tool_calls" && transformed.tools) {
    transformed.messages.unshift({
      role: "system",
      content: convertToolsToInstructions(transformed.tools),
    });
    delete (transformed as unknown as Record<string, unknown>)["tools"];
    logStep(
      context,
      "transform_tools",
      "Converted tool calls to system instructions",
    );
  } else if (from === "n > 1") {
    transformed.n = 1;
    logStep(context, "transform_choices", "Limited to single choice response");
  } else if (
    from === "structured_outputs" &&
    typeof transformed.responseFormat === "object"
  ) {
    const responseFormat = transformed.responseFormat as {
      json_schema?: { schema?: unknown };
    };
    transformed.responseFormat = "json_object";
    transformed.messages.unshift({
      role: "system",
      content: `Return response as JSON matching this schema: ${JSON.stringify(responseFormat.json_schema?.schema ?? {})}`,
    });
    logStep(
      context,
      "transform_structured_output",
      "Converted structured output to JSON mode with instructions",
    );
  }
}

export function applyTransformations(
  request: GenericLLMRequest,
  compatibility: CompatibilityResult,
  context: ConversionContext,
  logStep: LogStep,
): GenericLLMRequest {
  const transformed =
    context.passTools === true
      ? { ...request }
      : applyXmlToolMode({ ...request }, context, logStep);
  for (const transformation of compatibility.transformations) {
    applyCompatibilityTransformation(
      transformed,
      transformation.from,
      context,
      logStep,
    );
  }
  return transformed;
}
