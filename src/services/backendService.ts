/** Sends requests to the backend LLM: dispatch, retries, error handling. */

import axios, { type AxiosError, type AxiosResponse } from "axios";

import { config } from "../config.js";
import { OLLAMA_ENDPOINTS, OPENAI_ENDPOINTS } from "../constants/endpoints.js";
import { FORMAT_OLLAMA } from "../handlers/formatDetector.js";
import { logger } from "../logging/index.js";
import { upstreamErrorMessage } from "../utils/http/errorResponseHandler.js";
import { buildBackendHeaders, streamToString } from "../utils/http/index.js";

import { configService } from "./configService.js";

import type { BackendService } from "./contracts.js";
import type {
  BackendPayload,
  BackendError,
  RequestFormat,
  OpenAIResponse,
  OllamaResponse
} from "../types/index.js";
import type { Readable } from "stream";

interface BackendRequestHeaders {
  [key: string]: string | undefined;
}

class BackendServiceImpl implements BackendService {
  private async sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private parseRetryAfter(headerValue: string | undefined, maxMs = 3100): number | null {
    if (!headerValue) { return null; }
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
    streamRequested: boolean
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
    logger.debug(
      `[BACKEND REQUEST] Headers:`,
      JSON.stringify(loggedHeaders, null, 2),
    );

    logger.debug(`[BACKEND REQUEST] Payload:`, JSON.stringify(payload, null, 2));
  }

  private async postWithRetries<T>(
    url: string,
    payload: unknown,
    options: { headers: Record<string, string | undefined>; responseType: "json" | "stream" },
    maxRetries = 2,
    baseDelayMs = 500,
  ): Promise<AxiosResponse<T>> {
    let attempt = 0;
    // Use stream timeout for streaming requests, connection timeout otherwise
    const timeout = options.responseType === "stream"
      ? config.performance.streamConnectionTimeout
      : config.performance.connectionTimeout;

    for (; ;) {
      try {
        return await axios.post<T>(url, payload, { ...options, timeout });
      } catch (err) {
        const error = err as AxiosError;
        const status = error.response?.status ?? 0;
        const headers = error.response?.headers;
        const retryAfterHeader = headers?.["retry-after"];
        const retryAfterMs = this.parseRetryAfter(
          typeof retryAfterHeader === 'string' ? retryAfterHeader : undefined,
          3100
        );
        const retriable = (status >= 500 && status < 600) || !error.response || (status === 429 && retryAfterMs !== null);

        if (!retriable || attempt >= maxRetries) {
          throw error;
        }

        const backoff = retryAfterMs ?? Math.min(baseDelayMs * 2 ** attempt, 3100);
        logger.warn(`[BACKEND REQUEST] Retrying (${attempt + 1}/${maxRetries}) after ${backoff}ms due to ${status || "network error"}.`);
        await this.sleep(backoff);
        attempt++;
      }
    }
  }

  private async handleRequestError(
    error: AxiosError,
    clientFormat: RequestFormat,
    url: string,
  ): Promise<BackendError> {
    let errorMessage = `Backend ${clientFormat.toUpperCase()} request failed.`;
    let errorStatus = 500;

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
      const upstreamMessage = upstreamErrorMessage(errorBody);
      errorMessage += ` Status ${errorStatus}: ${upstreamMessage}`;
      logger.error(`[BACKEND ERROR] ${url} returned ${errorStatus}: ${upstreamMessage}`);
      logger.debug("[BACKEND ERROR] Response body:", errorBody);
    } else if (error.request) {
      errorMessage += " No response received from the backend.";
      errorStatus = 504;
      logger.error(`[BACKEND ERROR] No response from ${url}: ${error.code ?? error.message}`);
    } else {
      errorMessage += ` Request setup failed: ${error.message}`;
      logger.error(`[BACKEND ERROR] Request setup failed for ${url}: ${error.message}`);
    }


    const backendError = new Error(errorMessage) as BackendError;
    backendError.status = errorStatus;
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
    headers?: Record<string, string | string[] | undefined>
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

    // Fail-safe: Ensure tools are stripped if passTools is false
    // This guarantees no tools are sent to the backend API directly as requested
    if (!configService.shouldPassTools()) {
      const payloadObj = backendPayload as Record<string, unknown>;
      if (payloadObj['tools'] || payloadObj['tool_choice']) {
        logger.debug("[BACKEND] Stripping native tools/tool_choice from payload (passTools=false)");
        delete payloadObj['tools'];
        delete payloadObj['tool_choice'];
      }
    }

    // Determine URL based on format (supports auto-detection)
    let apiUrl: string;
    let endpointPath = "";

    if (format === FORMAT_OLLAMA) {
      // Use Ollama backend URL
      const baseUrl = configService.getOllamaBackendUrl();
      apiUrl = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
      endpointPath = OLLAMA_ENDPOINTS.CHAT;
    } else {
      // Use OpenAI backend URL
      let baseUrl = configService.getOpenAIBackendUrl();
      // Remove trailing slash
      baseUrl = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;

      // Check if URL already includes the chat completions endpoint
      if (baseUrl.endsWith("/chat/completions") || baseUrl.endsWith(OPENAI_ENDPOINTS.CHAT_COMPLETIONS)) {
        apiUrl = baseUrl;
      } else if (baseUrl.endsWith("/v1")) {
        apiUrl = `${baseUrl}/chat/completions`;
      } else {
        apiUrl = `${baseUrl}${OPENAI_ENDPOINTS.CHAT_COMPLETIONS}`;
      }
    }

    if (!apiUrl) {
      throw new Error(
        `Backend URL is not properly configured for ${format} format client. ` +
        `Check your config.json file - make sure backends.defaultBaseUrls is set correctly for your backend mode.`,
      );
    }

    const fullUrl = format === FORMAT_OLLAMA ? `${apiUrl}${endpointPath}` : apiUrl;

    this.logRequest(backendPayload, backendHeaders, format, fullUrl, stream);

    try {
      const response: AxiosResponse<OpenAIResponse | OllamaResponse | Readable> = await this.postWithRetries(
        fullUrl,
        backendPayload,
        {
          headers: backendHeaders,
          responseType: stream ? "stream" : "json",
        },
        2, // retries
        500, // base delay
      );

      logger.debug(
        `[BACKEND RESPONSE] Status: ${response.status} (${response.headers["content-type"] ?? "N/A"})`,
      );

      return response.data;
    } catch (error: unknown) {
      throw await this.handleRequestError(error as AxiosError, format, fullUrl);
    }
  }
}

export const backendService = new BackendServiceImpl();
