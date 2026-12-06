import { logger } from "../../logging/index.js";
import { configService } from "../../services/index.js";

import type { Request, Response } from "express";

/**
 * Extract authorization header from request
 * Returns string if present, undefined otherwise
 */
export function extractAuthHeader(req: Request): string | undefined {
  return typeof req.headers.authorization === "string"
    ? req.headers.authorization
    : undefined;
}

export function logDebugResponse(context: string, response: unknown): void {
  if (configService.isDebugMode()) {
    logger.debugJson(`[${context}] Response payload:`, response);
  }
}

export function sendSuccessJSON(
  res: Response,
  data: unknown,
  debugContext?: string,
): void {
  if (debugContext) {
    logDebugResponse(debugContext, data);
  }
  res.status(200).json(data);
}

export function getBackendContext(req: Request): {
  backendMode: "ollama" | "openai";
  authHeader: string | undefined;
} {
  return {
    backendMode: configService.getBackendMode(),
    authHeader: extractAuthHeader(req),
  };
}
