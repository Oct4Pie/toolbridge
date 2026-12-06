export const OLLAMA_ENDPOINTS = {
  CHAT: "/api/chat",

  GENERATE: "/api/generate",

  TAGS: "/api/tags",

  SHOW: "/api/show",

  PULL: "/api/pull",

  PUSH: "/api/push",

  CREATE: "/api/create",

  DELETE: "/api/delete",

  COPY: "/api/copy",

  VERSION: "/api/version",
} as const;

export const OPENAI_ENDPOINTS = {
  CHAT_COMPLETIONS: "/v1/chat/completions",

  MODELS: "/v1/models",

  MODEL_INFO: (modelId: string) => `/v1/models/${modelId}`,

  EMBEDDINGS: "/v1/embeddings",

  /** Legacy completions */
  COMPLETIONS: "/v1/completions",
} as const;

export const TOOLBRIDGE_ENDPOINTS = {
  HEALTH: "/",

  DOCS: "/",
} as const;
