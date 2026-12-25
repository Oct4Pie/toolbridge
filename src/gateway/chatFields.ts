import { GatewayError } from "./provider.js";
import { asObject } from "./providerStream.js";

/**
 * Fields a tenant may send to a provider. Others can choose another model than
 * the key allows (`models`, `route`), store the request, or add costs.
 */
const CHAT_FIELDS = [
  "audio",
  "chat_template_kwargs",
  "frequency_penalty",
  "logit_bias",
  "logprobs",
  "messages",
  "min_p",
  "modalities",
  "parallel_tool_calls",
  "prediction",
  "presence_penalty",
  "prompt_cache_key",
  "reasoning",
  "reasoning_effort",
  "repetition_penalty",
  "response_format",
  "safety_identifier",
  "seed",
  "stop",
  "stream_options",
  "temperature",
  "thinking",
  "tool_choice",
  "tools",
  "top_k",
  "top_logprobs",
  "top_p",
  "user",
  "verbosity",
];

/** The parts of an OpenAI request that may go to a provider. */
export function allowedFields(
  body: Record<string, unknown>,
  extraFields: string[],
): Record<string, unknown> {
  // Providers have tools of their own, which can run other models.
  const tools = Array.isArray(body["tools"]) ? body["tools"] : [];
  const typeOf = (tool: unknown): unknown => asObject(tool)["type"];
  if (tools.some((tool) => (typeOf(tool) ?? "function") !== "function")) {
    throw new GatewayError(400, "Only function and custom tools are supported");
  }
  const allowed = new Set([...CHAT_FIELDS, ...extraFields]);
  return Object.fromEntries(
    Object.entries(body).filter(([field]) => allowed.has(field)),
  );
}
