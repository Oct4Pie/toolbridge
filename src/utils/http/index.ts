/**
 * HTTP Module
 *
 * HTTP-related utilities for headers, streaming, and SSE.
 * Note: OpenAI-specific chunk creation functions have been moved to
 * the translation layer (OpenAIConverter) to maintain SSOT.
 */

export { buildBackendHeaders, redactHeaders, resolveOllamaAuthHeader } from './headerUtils.js';
export { formatSSEChunk, parseSSEDataLine } from './sseUtils.js';
export { streamToString } from './streamUtils.js';
