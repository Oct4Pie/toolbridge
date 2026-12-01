/**
 * Transformation Utilities
 *
 * Helper functions for applying transformations to generic requests
 * when target providers don't support certain features.
 */

import {
  buildXMLToolInstructionsFromGeneric,
  createToolReminderMessage,
  needsToolReinjection,
  normalizeGenericTools,
} from '../tools/index.js';

import { isRecord } from './typeGuards.js';

import type { OpenAIMessage } from '../../types/openai.js';
import type {
  GenericLLMRequest,
  CompatibilityResult,
  ConversionContext,
  GenericMessage,
  GenericToolCall,
  GenericToolChoice,
} from '../types/index.js';

// Helper functions defined before use to avoid no-use-before-define lint errors

function stripNativeToolFields(
  request: GenericLLMRequest,
  toolChoice: GenericToolChoice | undefined,
  context: ConversionContext,
  logStep: (context: ConversionContext, step: string, description: string) => void
): GenericLLMRequest {
  const sanitized: GenericLLMRequest = { ...request };

  if (sanitized.tools) {
    delete (sanitized as unknown as Record<string, unknown>)['tools'];
  }

  if (sanitized.toolChoice !== undefined) {
    delete (sanitized as unknown as Record<string, unknown>)['toolChoice'];
  }

  if (sanitized.parallelToolCalls !== undefined) {
    delete (sanitized as unknown as Record<string, unknown>)['parallelToolCalls'];
  }

  const openaiExtensions = sanitized.extensions?.openai;
  if (openaiExtensions && typeof openaiExtensions === 'object') {
    const clone = { ...openaiExtensions } as Record<string, unknown>;
    if ('functionCall' in clone) {
      delete clone['functionCall'];
    }

    sanitized.extensions = {
      ...sanitized.extensions,
      openai: clone,
    };
  }

  logStep(
    context,
    'strip_native_tools',
    toolChoice === 'none'
      ? 'Removed native tool metadata (toolChoice=none) to honor passTools=false'
      : 'Removed native tool metadata due to passTools=false configuration',
  );

  return sanitized;
}

function contentToText(content: GenericMessage['content']): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .filter((text) => text.length > 0)
      .join('\n');
  }
  return '';
}

/**
 * In long conversations, repeat the tool list just before the latest message.
 */
function insertToolReminder(
  messages: GenericMessage[],
  tools: NonNullable<GenericLLMRequest['tools']>,
  context: ConversionContext,
  logStep: (context: ConversionContext, step: string, description: string) => void,
): void {
  const reinjection = context.toolReinjection;
  if (reinjection?.enabled !== true || messages.length < 2) {
    return;
  }
  const textMessages = messages.map((message) => ({ role: message.role, content: contentToText(message.content) }));
  if (!needsToolReinjection(textMessages as OpenAIMessage[], reinjection.tokenCount, reinjection.messageCount)) {
    return;
  }
  const reminder = createToolReminderMessage(normalizeGenericTools(tools));
  if (reminder === '') {
    return;
  }
  messages.splice(messages.length - 1, 0, { role: reinjection.type, content: reminder });
  logStep(context, 'tool_reinjection', `Inserted tool reminder as ${reinjection.type} message`);
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function xmlText(value: string): string {
  if (!/[<&]/.test(value)) {
    return value;
  }
  return `<![CDATA[${value.replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;
}

function renderToolCallAsXML(toolCall: GenericToolCall): string {
  const { name } = toolCall.function;
  let args: unknown = toolCall.function.arguments;
  if (typeof args === 'string') {
    try {
      args = args.trim() === '' ? {} : JSON.parse(args);
    } catch {
      args = { input: args };
    }
  }

  const params = isRecord(args)
    ? Object.entries(args).map(([key, value]) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      return `    <${key}>${xmlText(text)}</${key}>`;
    })
    : [];

  const idAttr = toolCall.id ? ` id="${escapeAttribute(toolCall.id)}"` : '';
  return `  <${name}${idAttr}>\n${params.join('\n')}\n  </${name}>`;
}

/**
 * Rewrites legacy `function_call` / `role: "function"` history as tool_calls / tool messages.
 */
function normalizeLegacyFunctionHistory(messages: GenericMessage[]): GenericMessage[] {
  const openCalls: GenericToolCall[] = [];

  return messages.map((message, index) => {
    const record = message as GenericMessage & { function_call?: unknown };
    const legacyCall = record.function_call;

    if (message.role === 'assistant' && isRecord(legacyCall) && typeof legacyCall['name'] === 'string') {
      const { function_call: _legacy, ...rest } = record;
      const args = legacyCall['arguments'];
      const call: GenericToolCall = {
        id: `call_${index}`,
        type: 'function',
        function: { name: legacyCall['name'], arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}) },
      };
      openCalls.push(call);
      return { ...rest, tool_calls: [...(rest.tool_calls ?? []), call] };
    }

    if (message.role === 'function') {
      const matchIndex = openCalls.findIndex((call) => call.function.name === message.name);
      const match = matchIndex === -1 ? undefined : openCalls.splice(matchIndex, 1)[0];
      return {
        ...message,
        role: 'tool',
        ...(match !== undefined && message.tool_call_id === undefined && { tool_call_id: match.id }),
      };
    }

    return message;
  });
}

/**
 * Rewrites assistant tool_calls and tool results as plain text for backends without native
 * tool support, which reject these fields.
 */
function flattenToolHistory(messages: GenericMessage[]): { messages: GenericMessage[]; changed: boolean } {
  const toolNamesById = new Map<string, string>();
  const result: GenericMessage[] = [];
  let changed = false;

  for (const message of normalizeLegacyFunctionHistory(messages)) {
    if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      for (const call of message.tool_calls) {
        toolNamesById.set(call.id, call.function.name);
      }
      const text = contentToText(message.content);
      const xml = `<toolbridge_calls>\n${message.tool_calls.map(renderToolCallAsXML).join('\n')}\n</toolbridge_calls>`;
      const { tool_calls: _toolCalls, ...rest } = message;
      result.push({ ...rest, content: text ? `${text}\n${xml}` : xml });
      changed = true;
      continue;
    }

    if (message.role === 'tool' || message.role === 'function') {
      const name = (message.tool_call_id ? toolNamesById.get(message.tool_call_id) : undefined) ?? message.name ?? 'tool';
      const idAttr = message.tool_call_id ? ` id="${escapeAttribute(message.tool_call_id)}"` : '';
      const block = `<tool_result name="${escapeAttribute(name)}"${idAttr}>\n${xmlText(contentToText(message.content))}\n</tool_result>`;
      const previous = result[result.length - 1];
      // Merge consecutive results into one user turn
      if (previous?.role === 'user' && typeof previous.content === 'string' && previous.content.startsWith('<tool_result')) {
        previous.content = `${previous.content}\n${block}`;
      } else {
        result.push({ role: 'user', content: block });
      }
      changed = true;
      continue;
    }

    result.push(message);
  }

  return { messages: result, changed };
}

function buildToolChoiceDirective(toolChoice: GenericToolChoice | undefined): string {
  if (!toolChoice || toolChoice === 'auto') {
    return '';
  }

  if (toolChoice === 'required') {
    return '\nYou MUST decide on the most appropriate tool from the list above and emit a valid XML tool call before providing any final answer.';
  }

  if (typeof toolChoice === 'object' && toolChoice.type === 'function' && toolChoice.function?.name) {
    return `\nYou MUST call the tool named "${toolChoice.function.name}" using the XML format described above before finalizing your response.`;
  }

  return '';
}

/**
 * Convert tools to instruction text for providers that don't support native tool calling
 */
function convertToolsToInstructions(tools: unknown[]): string {
  type ToolType = { function: { name: string; description?: string; parameters?: unknown } };
  const instructions = tools.map(tool => {
    const func = (tool as ToolType).function;
    return `Function: ${func.name}\nDescription: ${func.description ?? 'No description'}\nParameters: ${JSON.stringify(func.parameters ?? {})}`;
  }).join('\n\n');

  return `You have access to the following functions. When you need to use a function, respond with a JSON object containing the function name and parameters:\n\n${instructions}\n\nTo use a function, respond with: {"function": "function_name", "parameters": {...}}`;
}

/**
 * Apply transformations for unsupported features
 */
export function applyTransformations(
  request: GenericLLMRequest,
  compatibility: CompatibilityResult,
  context: ConversionContext,
  logStep: (context: ConversionContext, step: string, description: string) => void
): GenericLLMRequest {
  let transformed: GenericLLMRequest = { ...request };

  if (context.passTools !== true) {
    const tools = Array.isArray(transformed.tools) ? transformed.tools : [];
    const toolChoice = transformed.toolChoice;
    const hasTools = tools.length > 0;

    if (hasTools || toolChoice === 'none') {
      const messages = [...transformed.messages];
      let instructionsBlock = '';

      if (hasTools && toolChoice !== 'none') {
        const primaryInstructions = buildXMLToolInstructionsFromGeneric(tools);

        if (primaryInstructions.trim().length > 0) {
          const exclusiveNotice = '\nIMPORTANT: The tools listed above are the ONLY tools you may use. Only return XML tool calls when you genuinely need tool assistance.';
          const choiceDirective = buildToolChoiceDirective(toolChoice);
          instructionsBlock = `${primaryInstructions}${exclusiveNotice}${choiceDirective}`;

          const systemIndex = messages.findIndex((message) => message?.role === 'system');
          const hasInstructionsAlready = systemIndex !== -1
            && contentToText(messages[systemIndex]?.content).includes('# TOOL USAGE INSTRUCTIONS');

          if (!hasInstructionsAlready) {
            if (systemIndex !== -1 && messages[systemIndex]) {
              const baseContent = contentToText(messages[systemIndex].content);
              const updatedContent = baseContent.length > 0
                ? `${baseContent}\n\n---\n\n${instructionsBlock}`
                : instructionsBlock;

              messages[systemIndex] = {
                ...messages[systemIndex],
                content: updatedContent,
              };
            } else {
              messages.unshift({
                role: 'system',
                content: `You are a helpful AI assistant. When a tool is needed, emit only the XML described above. When no tool is required, respond normally.\n\n${instructionsBlock}`,
              });
            }

            logStep(context, 'inject_tool_instructions', 'Injected XML tool instructions into request messages');
          }

          insertToolReminder(messages, tools, context, logStep);
        }
      } else if (toolChoice === 'none') {
        const directive = 'Tool usage is disabled for this request. Provide your answer directly without calling any tools or emitting tool XML.';
        const systemIndex = messages.findIndex((message) => message?.role === 'system');

        if (systemIndex !== -1 && messages[systemIndex]) {
          const baseContent = contentToText(messages[systemIndex].content);
          if (!baseContent.includes('Tool usage is disabled for this request')) {
            const updatedContent = baseContent.length > 0
              ? `${baseContent}\n\n---\n\n${directive}`
              : directive;
            messages[systemIndex] = {
              ...messages[systemIndex],
              content: updatedContent,
            };
            logStep(context, 'tool_usage_disabled', 'Added directive to avoid tool calls');
          }
        } else {
          messages.unshift({
            role: 'system',
            content: `You are a helpful AI assistant. ${directive}`,
          });
          logStep(context, 'tool_usage_disabled', 'Inserted system directive to avoid tool calls');
        }
      }

      transformed = {
        ...transformed,
        messages,
      };

      transformed = stripNativeToolFields(transformed, toolChoice, context, logStep);
    }

    const flattened = flattenToolHistory(transformed.messages);
    if (flattened.changed) {
      transformed = { ...transformed, messages: flattened.messages };
      logStep(context, 'flatten_tool_history', 'Rewrote native tool call history as text for passTools=false');
    }
  }

  // Apply each transformation
  for (const transformation of compatibility.transformations) {
    switch (transformation.from) {
      case 'tool_calls':
        // Convert tool calls to system instructions
        if (transformed.tools) {
          const instructions = convertToolsToInstructions(transformed.tools);
          transformed.messages.unshift({
            role: 'system',
            content: instructions
          });
          delete (transformed as unknown as Record<string, unknown>)['tools']; // Remove tools property
          logStep(context, 'transform_tools', 'Converted tool calls to system instructions');
        }
        break;

      case 'n > 1':
        // Force single choice
        transformed.n = 1;
        logStep(context, 'transform_choices', 'Limited to single choice response');
        break;

      case 'structured_outputs':
        // Convert structured outputs to JSON mode
        if (typeof transformed.responseFormat === 'object') {
          const responseFormat = transformed.responseFormat as { json_schema?: { schema?: unknown } };
          transformed.responseFormat = 'json_object';
          // Add schema instruction to system message
          const schemaInstruction = `Return response as JSON matching this schema: ${JSON.stringify(responseFormat?.json_schema?.schema ?? {})}`;
          transformed.messages.unshift({
            role: 'system',
            content: schemaInstruction
          });
          logStep(context, 'transform_structured_output', 'Converted structured output to JSON mode with instructions');
        }
        break;
    }
  }

  return transformed;
}
