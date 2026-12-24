import { Readable } from "node:stream";

import axios, { type AxiosError, type AxiosResponse } from "axios";

import { config } from "../config.js";
import { OLLAMA_ENDPOINTS } from "../constants/endpoints.js";
import { FORMAT_OLLAMA } from "../handlers/formatDetector.js";
import { logger } from "../logging/index.js";
import { upstreamErrorMessage } from "../utils/http/errorResponseHandler.js";
import { buildBackendHeaders, streamToString } from "../utils/http/index.js";
import { sendWithStreamOptions } from "../utils/http/streamOptions.js";
import { sendWithMediaPolicy } from "../utils/media/mediaPolicy.js";

import { configService } from "./configService.js";

import type { BackendService } from "./contracts.js";
import type {
  BackendPayload,
  BackendError,
  RequestFormat,
  OpenAIResponse,
  OllamaResponse,
} from "../types/index.js";

interface BackendRequestHeaders {
  [key: string]: string | undefined;
}

/** Sends a chat again without attachments or options that the backend refuses. */
async function sendWithoutRefused<T>(
  payload: BackendPayload,
  url: string,
  send: (payload: BackendPayload) => Promise<T>,
): Promise<T> {
  const { stream_options: options, ...rest } = payload;
  return options === undefined
    ? sendWithMediaPolicy(payload, url, send)
    : sendWithStreamOptions(url, payload.model ?? "", (withOptions) =>
        sendWithMediaPolicy(withOptions ? payload : rest, url, send),
      );
}

/** For certificate errors, how to trust the backend without turning verification off. */
function certificateHint(code: string | undefined): string {
  return code && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)
    ? ". To trust the backend's certificate, set NODE_EXTRA_CA_CERTS to its certificate or CA file."
    : "";
}

class BackendServiceImpl implements BackendService {
  private async sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private parseRetryAfter(
    headerValue: string | undefined,
    maxMs = 3100,
  ): number | null {
    if (!headerValue) {
      return null;
    }
    const seconds = Number(headerValue);
    if (!Number.isNaN(seconds) && seconds >= 0) {
      return Math.min(Math.floor(seconds * 1000), maxMs);
    }
    return null;
  }

  private logRequest(
    payload: BackendPayload,
    headers: BackendRequestHeaders,
    format: RequestFormat,
    url: string,
    streamRequested: boolean,
  ): void {
    logger.debug(
      `\n[BACKEND REQUEST] Sending request to ${format.toUpperCase()} backend (${url})`,
    );
    logger.debug(`[BACKEND REQUEST] Method: POST, Stream: ${streamRequested}`);

    const loggedHeaders: BackendRequestHeaders = { ...headers };
    if (loggedHeaders["Authorization"]) {
      loggedHeaders["Authorization"] = "Bearer ********";
    }
    if (loggedHeaders["HTTP-Referer"]) {
      loggedHeaders["Referer"] = loggedHeaders["HTTP-Referer"];
      delete loggedHeaders["HTTP-Referer"];
    }
    logger.debugJson(`[BACKEND REQUEST] Headers:`, loggedHeaders);

    logger.debugJson(`[BACKEND REQUEST] Payload:`, payload);
  }

  private async postWithRetries<T>(
    url: string,
    payload: unknown,
    options: {
      headers: Record<string, string | undefined>;
      responseType: "json" | "stream";
    },
    maxRetries = 2,
    baseDelayMs = 500,
  ): Promise<AxiosResponse<T>> {
    let attempt = 0;
    const timeout =
      options.responseType === "stream"
        ? config.performance.streamConnectionTimeout
        : config.performance.connectionTimeout;

    for (;;) {
      try {
        return await axios.post<T>(url, payload, { ...options, timeout });
      } catch (err) {
        const error = err as AxiosError;
        const status = error.response?.status ?? 0;
        const headers = error.response?.headers;
        const retryAfterHeader = headers?.["retry-after"];
        const retryAfterMs = this.parseRetryAfter(
          typeof retryAfterHeader === "string" ? retryAfterHeader : undefined,
          3100,
        );
        const retriable =
          (status >= 500 && status < 600) ||
          !error.response ||
          (status === 429 && retryAfterMs !== null);

        if (!retriable || attempt >= maxRetries) {
          throw error;
        }

        const rejectedBody: unknown = error.response?.data;
        if (rejectedBody instanceof Readable) {
          rejectedBody.destroy();
        }
        const backoff =
          retryAfterMs ?? Math.min(baseDelayMs * 2 ** attempt, 3100);
        logger.warn(
          `[BACKEND REQUEST] Retrying (${attempt + 1}/${maxRetries}) after ${backoff}ms due to ${status || "network error"}.`,
        );
        await this.sleep(backoff);
        attempt++;
      }
    }
  }

  private async handleRequestError(
    error: AxiosError,
    clientFormat: RequestFormat,
    url: string,
    model: unknown,
  ): Promise<BackendError> {
    // Name the model: a refusal such as 404 "model not found" is about it.
    const forModel = typeof model === "string" && model ? ` for ${model}` : "";
    let errorMessage = `Backend ${clientFormat.toUpperCase()} request${forModel} failed.`;
    let errorStatus = 500;
    let upstreamMessage: string | undefined;

    if (error.response) {
      errorStatus = error.response.status;
      let errorBody = "";
      try {
        const data: unknown = error.response.data;
        if (data && typeof data === "object" && "readable" in data) {
          errorBody = await streamToString(data as Readable);
        } else {
          errorBody = typeof data === "string" ? data : JSON.stringify(data);
        }
      } catch (readError: unknown) {
        errorBody = `[unreadable error body: ${readError instanceof Error ? readError.message : String(readError)}]`;
      }
      upstreamMessage = upstreamErrorMessage(errorBody);
      errorMessage += ` Status ${errorStatus}: ${upstreamMessage}`;
      logger.error(
        `[BACKEND ERROR] ${url}${forModel} returned ${errorStatus}: ${upstreamMessage}`,
      );
      logger.debug("[BACKEND ERROR] Response body:", errorBody);
    } else if (error.request) {
      // The code alone (ECONNREFUSED, DEPTH_ZERO_SELF_SIGNED_CERT, ...) tells
      // the client why without the backend address that error.message holds.
      errorMessage += ` No response received from the backend${error.code ? ` (${error.code})` : ""}.`;
      errorStatus = 504;
      logger.error(
        `[BACKEND ERROR] No response from ${url}: ${error.code ?? error.message}${certificateHint(error.code)}`,
      );
    } else {
      errorMessage += ` Request setup failed: ${error.message}`;
      logger.error(
        `[BACKEND ERROR] Request setup failed for ${url}: ${error.message}`,
      );
    }

    const backendError = new Error(errorMessage) as BackendError;
    backendError.status = errorStatus;
    backendError.upstreamMessage = upstreamMessage;
    if (error.response) {
      backendError.response = error.response;
    }
    backendError.request = error.request;

    throw backendError;
  }

  async sendRequest(
    payload: unknown,
    stream: boolean,
    format: RequestFormat,
    provider: string,
    authHeader?: string,
    headers?: Record<string, string | string[] | undefined>,
  ): Promise<unknown | Readable> {
    const backendHeaders: BackendRequestHeaders = buildBackendHeaders(
      authHeader,
      headers,
      "chat",
      format,
      provider,
    );

    const backendPayload = payload as BackendPayload;
    backendPayload.stream = stream;

    let apiUrl: string;
    let endpointPath = "";

    if (format === FORMAT_OLLAMA) {
      const baseUrl = configService.getOllamaBackendUrl();
      apiUrl = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
      endpointPath = OLLAMA_ENDPOINTS.CHAT;
    } else {
      apiUrl = configService.getOpenAIChatUrl();
    }

    if (!apiUrl) {
      throw new Error(
        `Backend URL is not properly configured for ${format} format client. ` +
          `Check your config.json file - make sure backends.defaultBaseUrls is set correctly for your backend mode.`,
      );
    }

    const fullUrl =
      format === FORMAT_OLLAMA ? `${apiUrl}${endpointPath}` : apiUrl;

    return sendWithoutRefused(backendPayload, fullUrl, (body) =>
      this.postChat(body, {
        headers: backendHeaders,
        format,
        url: fullUrl,
        stream,
      }),
    );
  }

  private async postChat(
    payload: BackendPayload,
    target: {
      headers: BackendRequestHeaders;
      format: RequestFormat;
      url: string;
      stream: boolean;
    },
  ): Promise<OpenAIResponse | OllamaResponse | Readable> {
    const { headers, format, url, stream } = target;
    this.logRequest(payload, headers, format, url, stream);

    try {
      const response: AxiosResponse<
        OpenAIResponse | OllamaResponse | Readable
      > = await this.postWithRetries(
        url,
        payload,
        {
          headers,
          responseType: stream ? "stream" : "json",
        },
        2,
        500,
      );

      logger.debug(
        `[BACKEND RESPONSE] Status: ${response.status} (${response.headers["content-type"] ?? "N/A"})`,
      );

      return response.data;
    } catch (error: unknown) {
      throw await this.handleRequestError(
        error as AxiosError,
        format,
        url,
        payload.model,
      );
    }
  }
}

export const backendService = new BackendServiceImpl();
