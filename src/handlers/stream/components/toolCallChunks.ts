import type {
  ExtractedToolCall,
  OpenAIStreamChunk,
} from "../../../types/index.js";

const chunkBase = (
  model: string,
  now: number,
): Pick<OpenAIStreamChunk, "id" | "object" | "created" | "model"> => ({
  id: `chatcmpl-proxy-func-${now}`,
  object: "chat.completion.chunk",
  created: Math.floor(now / 1000),
  model,
});

/** The calls found so far. The finish chunk follows once the reply ends. */
export const createToolCallStreamChunks = (
  calls: ExtractedToolCall[],
  model: string,
  firstIndex = 0,
): OpenAIStreamChunk[] => {
  const now = Date.now();
  const base = chunkBase(model, now);

  const callChunks: OpenAIStreamChunk[] = calls.map((call, index) => ({
    ...base,
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: firstIndex + index,
              id: `call_${now}_${firstIndex + index}`,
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

  const role: OpenAIStreamChunk = {
    ...base,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  };
  return firstIndex === 0 && calls.length > 0
    ? [role, ...callChunks]
    : callChunks;
};

export const createToolCallFinishChunk = (
  model: string,
): OpenAIStreamChunk => ({
  ...chunkBase(model, Date.now()),
  choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
});
