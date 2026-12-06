import type {
  ExtractedToolCall,
  OpenAIStreamChunk,
} from "../../../types/index.js";

export const createToolCallStreamChunks = (
  calls: ExtractedToolCall[],
  model: string,
): OpenAIStreamChunk[] => {
  const now = Date.now();
  const base = {
    id: `chatcmpl-proxy-func-${now}`,
    object: "chat.completion.chunk" as const,
    created: Math.floor(now / 1000),
    model,
  };

  const callChunks: OpenAIStreamChunk[] = calls.map((call, index) => ({
    ...base,
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index,
              id: `call_${now}_${index}`,
              type: "function" as const,
              function: {
                name: call.name,
                arguments:
                  typeof call.arguments === "string"
                    ? call.arguments
                    : JSON.stringify(call.arguments ?? {}),
              },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  }));

  return [
    {
      ...base,
      choices: [
        {
          index: 0,
          delta: { role: "assistant" as const },
          finish_reason: null,
        },
      ],
    },
    ...callChunks,
    {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" as const }],
    },
  ];
};

export const extractedCalls = (extraction: {
  toolCall?: ExtractedToolCall;
  toolCalls?: ExtractedToolCall[];
}): ExtractedToolCall[] =>
  extraction.toolCalls ?? (extraction.toolCall ? [extraction.toolCall] : []);
