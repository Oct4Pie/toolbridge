import type { OpenAITool } from "./openai.js";

export type RequestFormat = "openai" | "ollama";

export interface ToolCallDetectionResult {
  isPotential: boolean;
  isCompletedXml: boolean;
  rootTagName: string | null;
  confidence: number;
  mightBeToolCall: boolean;
}

/** Each tool's `parameters` schema, by lower-case tool name. */
export type ToolSchemas = ReadonlyMap<string, Record<string, unknown>>;

export interface ExtractedToolCall {
  name: string;
  arguments: Record<string, unknown> | string;
}

export interface BackendPayload {
  model: string;
  messages?: Array<{
    role: string;
    content: string;
  }>;
  prompt?: string;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  stream?: boolean;
  tools?: OpenAITool[];
  tool_choice?: unknown;
  functions?: unknown;
  function_call?: unknown;
  options?: Record<string, unknown>;
  template?: string;
  [key: string]: unknown;
}

export interface StreamProcessor {
  res?: import("express").Response | undefined;
  processChunk(chunk: Buffer | string): void | Promise<void>;
  /** Sends something that clients ignore, so that the connection stays open. */
  keepAlive(): void;
  setTools?(tools: OpenAITool[]): void;
  setStreamOptions?(options?: { include_usage?: boolean }): void;
  handleDone?(): void;
  /**
   * Ends the reply if the model called a tool and then made up its result, and
   * says whether it did. What the backend still sends would be based on that.
   */
  stopEarly?(): boolean;
  end(): void;
  closeStream?(message?: string | null): void;
  closeStreamWithError?(errorMessage: string): void;
  /** Reads only this many calls from the text of a reply. */
  limitCalls?(maxCalls: number): void;
}

export interface ToolCallHandlerConfig {
  enableToolReinjection: boolean;
  toolReinjectionMessageCount: number;
  toolReinjectionTokenCount: number;
  toolReinjectionType: "system" | "user";
}

export interface ProxyConfig {
  proxyPort: number;
  proxyHost: string;
  backendLlmBaseUrl: string;
  backendLlmApiKey: string;
  debugMode: boolean;
  streamConnectionTimeout: number;
  ollamaBaseUrl?: string;
  ollamaDefaultContextLength: number;
}

/** What an OpenAI error says next to its message. */
export interface OpenAIErrorDetails {
  type?: unknown;
  param?: unknown;
  code?: unknown;
}

/** What a client can use of a backend's error, besides its status and message. */
export interface UpstreamFields {
  upstreamDetails?: OpenAIErrorDetails;
  /** The Retry-After header, as the backend wrote it. */
  retryAfter?: string;
}

export interface BackendError extends Error, UpstreamFields {
  status?: number;
  /** What the backend itself said, without our wording around it. */
  upstreamMessage?: string | undefined;
  response?: {
    status: number;
    data: unknown;
  };
  request?: unknown;
}

export interface RequestContext {
  clientRequestFormat: RequestFormat;
  backendTargetFormat: RequestFormat;
  originalTools: OpenAITool[];
  clientRequestedStream: boolean;
  clientAuthHeader: string;
  clientHeaders: Record<string, string>;
}

export interface XMLParserStrategy {
  canHandle(text: string, toolName: string): boolean;
  extract(text: string, toolName: string): ExtractedToolCall | null;
}

export interface XMLParsingResult {
  success: boolean;
  toolCall: ExtractedToolCall | null;
  strategy: string;
  error?: string;
}

export interface InternalStreamChunk {
  type: "content" | "tool_call" | "done" | "error";
  content?: string;
  toolCall?: ExtractedToolCall;
  error?: string;
  metadata?: {
    chunkIndex: number;
    timestamp: number;
  };
}

/** What came before the text that is looked at next. */
export interface TextBefore {
  hasText: boolean;
  /** The backticks that opened a code span or block, if it is still open. */
  code: string;
  /** Backticks at the end, which more of them may follow. */
  ticks: string;
}

export interface PartialToolCallState {
  rootTag: string | null;
  isPotential: boolean;
  mightBeToolCall: boolean;
  buffer: string;
  identifiedToolName: string | null;
  thinkCarry?: string;
  /** Nothing can complete the call before one of these arrives. */
  closingTags?: string[];
  /** The end of the text so far, where such a tag may have started. */
  tail?: string;
  before?: TextBefore;
}

export interface PartialExtractionResult {
  complete: boolean;
  /** Whether the call is in a format of the model's own. */
  isKnownFormat?: boolean;
  toolCall?: ExtractedToolCall;
  toolCalls?: ExtractedToolCall[];
  content?: string;
  startIndex?: number;
  partialState?: PartialToolCallState;
  /** Where a call may start in text that can be passed on up to there. */
  heldFrom?: number;
}
