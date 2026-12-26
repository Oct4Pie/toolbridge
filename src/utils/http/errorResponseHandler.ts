import { STATUS_CODES } from "node:http";

import axios, { type AxiosResponse } from "axios";

import { openaiErrorBody, openaiErrorDetails } from "./openaiError.js";

import type {
  BackendError,
  RequestFormat,
  UpstreamFields,
} from "../../types/toolbridge.js";
import type { Response } from "express";

const logger = console;

/** An error with the status to answer the client with. */
export class HTTPError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly upstream: UpstreamFields = {},
  ) {
    super(message);
  }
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

export function upstreamFields(
  { headers }: AxiosResponse,
  body: unknown,
): UpstreamFields {
  const retryAfter: unknown = headers?.["retry-after"];
  return {
    upstreamDetails: openaiErrorDetails(body),
    ...(typeof retryAfter === "string" && { retryAfter }),
  };
}

const UNREACHABLE = new Set(["ECONNREFUSED", "ENOTFOUND"]);

/** `error` with the status for the client. `context` says what a backend failed at. */
export function toHTTPError(error: unknown, context?: string): HTTPError {
  if (error instanceof HTTPError) {
    return error;
  }
  const request = axios.isAxiosError<unknown>(error) ? error : undefined;
  const code = request?.code ?? "";
  // The error for a host with several addresses has a code but no message.
  const reason = request?.message === "" ? code : extractErrorMessage(error);
  const message = context ? `${context}: ${reason}` : reason;
  if (request?.response) {
    const { status, data } = request.response;
    return new HTTPError(
      message,
      status,
      upstreamFields(request.response, data),
    );
  }
  if (UNREACHABLE.has(code)) {
    return new HTTPError(`Cannot connect to backend: ${message}`, 503);
  }
  return new HTTPError(message, request || context ? 502 : 500);
}

function statusName(status: number): string {
  return status === 429
    ? "Rate Limited"
    : (STATUS_CODES[status] ?? `HTTP ${status}`);
}

export function sendHTTPError(
  res: Response,
  error: unknown,
  context: string,
  clientFormat?: RequestFormat,
): void {
  logger.error(`[${context}] Error: ${describeError(error)}`);

  const { status, message, upstream } = toHTTPError(error);

  if (upstream.retryAfter) {
    res.setHeader("Retry-After", upstream.retryAfter);
  }
  res
    .status(status)
    .json(
      clientFormat === "openai"
        ? openaiErrorBody(status, message, upstream.upstreamDetails)
        : { error: statusName(status), message },
    );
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

const lateErrorReplies = new WeakSet<Response>();

/** Marks a reply whose json() can report an error after its headers are sent. */
export function acceptLateErrors(res: Response): void {
  lateErrorReplies.add(res);
}

/** Whether the client can still be sent an error through json(). */
export function canSendError(res: Response): boolean {
  return !res.headersSent || (lateErrorReplies.has(res) && !res.writableEnded);
}

export function handleStreamingBackendError(
  res: Response,
  error: unknown,
  context: string,
  customErrorMessage?: string,
  clientFormat?: RequestFormat,
): void {
  const backendError = error as BackendError;

  logBackendError(context, backendError);

  if (canSendError(res)) {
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

    if (backendError.retryAfter && !res.headersSent) {
      res.setHeader("Retry-After", backendError.retryAfter);
    }
    res
      .status(statusCode)
      .json(
        clientFormat === "openai"
          ? openaiErrorBody(statusCode, message, backendError.upstreamDetails)
          : { error: message, statusCode },
      );
  } else if (!res.writableEnded) {
    logger.error("[ERROR] Headers already sent, attempting to end stream.");
    res.end();
  } else {
    logger.error(
      "[ERROR] Headers sent and stream ended. Cannot send error response.",
    );
  }
}
