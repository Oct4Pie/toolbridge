import axios from "axios";

import type { BackendError } from "../../types/toolbridge.js";
import type { Response } from "express";

const logger = console;

export enum ErrorSeverity {
  INFO = "INFO",
  WARNING = "WARNING",
  ERROR = "ERROR",
  CRITICAL = "CRITICAL",
}

export interface HTTPErrorResponse {
  error: string;
  message: string;
  statusCode: number;
}

export function detectHTTPError(errorMessage: string): HTTPErrorResponse {
  const msg = errorMessage.toLowerCase();

  if (msg.includes("econnrefused") || msg.includes("enotfound")) {
    return {
      error: "Service Unavailable",
      message: `Cannot connect to backend: ${errorMessage}`,
      statusCode: 503,
    };
  }

  if (msg.includes("failed to fetch") || msg.includes("network error")) {
    return {
      error: "Bad Gateway",
      message: errorMessage,
      statusCode: 502,
    };
  }

  if (msg.includes("401") || msg.includes("unauthorized")) {
    return {
      error: "Unauthorized",
      message: errorMessage,
      statusCode: 401,
    };
  }

  if (msg.includes("429") || msg.includes("rate limit")) {
    return {
      error: "Rate Limited",
      message: errorMessage,
      statusCode: 429,
    };
  }

  if (msg.includes("404") || /not\s+found/.test(msg)) {
    return {
      error: "Not Found",
      message: errorMessage,
      statusCode: 404,
    };
  }

  return {
    error: "Internal Server Error",
    message: errorMessage,
    statusCode: 500,
  };
}

export function extractErrorMessage(error: unknown): string {
  if (error === null || error === undefined) {
    return "Unknown error (empty response)";
  }

  if (error instanceof Error) {
    return error.message || "Unknown error";
  }

  if (typeof error === "string") {
    return error.trim() || "Unknown error (empty string)";
  }

  if (typeof error === "object") {
    const errorObj = error as Record<string, unknown>;

    const messageVal = errorObj["message"];
    if (typeof messageVal === "string" && messageVal.trim()) {
      return messageVal.trim();
    }

    const errorProp = errorObj["error"];
    if (errorProp !== undefined) {
      if (typeof errorProp === "string" && errorProp.trim()) {
        return errorProp.trim();
      }
      if (typeof errorProp === "object" && errorProp !== null) {
        const nestedError = errorProp as Record<string, unknown>;
        const nestedMessage = nestedError["message"];
        if (typeof nestedMessage === "string" && nestedMessage.trim()) {
          return nestedMessage.trim();
        }
      }
    }

    // Try JSON.stringify for objects, but avoid '[object Object]'
    try {
      const stringified = JSON.stringify(error);
      if (stringified && stringified !== "{}" && stringified !== "[]") {
        return `Error details: ${stringified}`;
      }
    } catch {}
  }

  return "Unknown error";
}

export function logBackendError(context: string, error: BackendError): void {
  const status = error.response?.status ?? error.status;
  logger.error(
    `[${context}] ${error.message}${status ? ` (status ${status})` : ""}`,
  );
}

const MAX_UPSTREAM_MESSAGE_LENGTH = 300;

/** Short error message from an upstream error body, safe to log and return to clients. */
export function upstreamErrorMessage(body: string): string {
  let message = body;
  try {
    message = extractErrorMessage(JSON.parse(body));
  } catch {}
  message = message.replace(/\s+/g, " ").trim();
  if (!message) {
    return "no error message";
  }
  return message.length > MAX_UPSTREAM_MESSAGE_LENGTH
    ? `${message.slice(0, MAX_UPSTREAM_MESSAGE_LENGTH)}...`
    : message;
}

/** One-line description of an error without request config or headers. */
export function describeError(error: unknown): string {
  if (axios.isAxiosError(error)) {
    const method = error.config?.method?.toUpperCase() ?? "";
    const target = error.config?.url ?? "";
    const status = error.response?.status;
    return [error.code, method, target, status, error.message]
      .filter(Boolean)
      .join(" ");
  }
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code ? `${code} ${error.message}` : error.message;
  }
  return extractErrorMessage(error);
}

export function sendHTTPError(
  res: Response,
  error: unknown,
  context: string,
): void {
  logger.error(`[${context}] Error: ${describeError(error)}`);

  const errorMessage = extractErrorMessage(error);
  const httpError = detectHTTPError(errorMessage);

  res.status(httpError.statusCode).json({
    error: httpError.error,
    message: httpError.message,
  });
}

export function sendValidationError(
  res: Response,
  message: string,
  context?: string,
): void {
  if (context) {
    logger.error(`[${context}] Validation error: ${message}`);
  }

  res.status(400).json({
    error: "Bad Request",
    message,
  });
}

export function handleStreamingBackendError(
  res: Response,
  error: unknown,
  context: string,
  customErrorMessage?: string,
): void {
  const backendError = error as BackendError;

  logBackendError(context, backendError);

  if (!res.headersSent) {
    const statusCode = backendError.status ?? 500;

    let errorMessage = extractErrorMessage(backendError);

    if (
      !errorMessage ||
      errorMessage === "Unknown error" ||
      errorMessage === "Unknown error (empty response)"
    ) {
      errorMessage = `Backend request failed (HTTP ${statusCode})`;
    }

    const message =
      customErrorMessage ?? `[HTTP ${statusCode}] ${errorMessage}`;

    res.status(statusCode).json({
      error: message,
      statusCode: statusCode,
    });
  } else if (!res.writableEnded) {
    logger.error("[ERROR] Headers already sent, attempting to end stream.");
    res.end();
  } else {
    logger.error(
      "[ERROR] Headers sent and stream ended. Cannot send error response.",
    );
  }
}

export function createOpenAIErrorPayload(
  message: string,
  type: string = "proxy_error",
): Record<string, unknown> {
  return {
    object: "error",
    message,
    type,
    code: null,
    param: null,
  };
}

export function createOllamaErrorPayload(
  message: string,
): Record<string, unknown> {
  return {
    error: message,
    done: true,
  };
}
