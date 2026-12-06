import type { RequestFormat } from "../types/index.js";

export const FORMAT_OPENAI: RequestFormat = "openai";
export const FORMAT_OLLAMA: RequestFormat = "ollama";
export const FORMAT_UNKNOWN = "unknown";

/**
 * @deprecated Use formatDetectionService for detection.
 */
export const DEPRECATED_NOTICE =
  "formatDetector.ts is deprecated. Use formatDetectionService from services layer.";
