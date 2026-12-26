export type * from "./toolbridge.js";

export type {
  OpenAIRequest,
  OpenAIResponse,
  OpenAIStreamChunk,
  OpenAITool,
  OpenAIFunction,
  OpenAIMessage,
  StreamingDelta,
} from "./openai.js";

export type { Datum as OpenAIModel } from "./generated/openai/models-list.js";

export type {
  OllamaRequest,
  OllamaResponse,
  OllamaStreamChunk,
  OllamaMessage,
  OllamaModelInfo,
  OllamaResponseFields,
  OllamaStreamChunkFields,
  OllamaEndpoint,
} from "./ollama.js";

declare global {
  namespace NodeJS {
    interface ProcessEnv {
      PROXY_HOST: string;
      PROXY_PORT: string;
      BACKEND_LLM_BASE_URL: string;
      BACKEND_LLM_API_KEY: string;
      OLLAMA_BASE_URL?: string;
      DEBUG_MODE: string;
    }
  }
}
