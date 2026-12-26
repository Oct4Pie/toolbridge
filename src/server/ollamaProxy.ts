import { createProxyMiddleware } from "http-proxy-middleware";

import { OLLAMA_EFFECTIVE_BACKEND_URL } from "../config.js";
import { logger } from "../logging/index.js";
import { describeError } from "../utils/http/errorResponseHandler.js";
import { redactHeaders, resolveOllamaAuthHeader } from "../utils/http/index.js";
import { logRequestDetails } from "../utils/http/proxyLogging.js";
import {
  buildProxyRequestInfo,
  collectBackendHeaders,
  getOriginalUrl,
  type ProxyResponse,
} from "../utils/http/proxyUtils.js";
import { addQuery, splitUrl } from "../utils/url/addPath.js";

import type { Request } from "express";
import type { ClientRequest, IncomingMessage, ServerResponse } from "http";

// The proxy would put the query of a target in front of the path.
const { address: PROXY_TARGET, query: TARGET_QUERY } = splitUrl(
  OLLAMA_EFFECTIVE_BACKEND_URL,
);

const ollamaProxyOptions = {
  target: PROXY_TARGET,
  changeOrigin: true,

  pathRewrite: (path: string, req: IncomingMessage): string => {
    const original = getOriginalUrl(req, path);
    logger.debug(
      `\n[OLLAMA PROXY] Proxying: ${original} -> ${PROXY_TARGET}${path}`,
    );
    return addQuery(path, TARGET_QUERY);
  },

  on: {
    proxyReq: (
      proxyReq: ClientRequest,
      req: IncomingMessage,
      _res: ServerResponse,
    ): void => {
      const expressReq = req as Request;
      logRequestDetails(
        "OLLAMA CLIENT REQUEST",
        {
          method: expressReq.method,
          headers: expressReq.headers,
          body: undefined,
          ip: expressReq.ip,
          originalUrl: expressReq.originalUrl,
          path: expressReq.path,
        },
        expressReq.headers,
        undefined,
      );

      const backendAuth = resolveOllamaAuthHeader(
        expressReq.headers["authorization"],
      );
      if (backendAuth !== undefined) {
        proxyReq.setHeader("authorization", backendAuth);
      }

      if (expressReq.method === "POST" && expressReq.body !== undefined) {
        proxyReq.setHeader("content-type", "application/json");
      }

      const backendUrl = `${new URL(PROXY_TARGET).origin}${proxyReq.path}`;
      const actualBackendHeaders = collectBackendHeaders(proxyReq);
      const proxyRequestInfo = buildProxyRequestInfo(
        expressReq,
        backendUrl,
        undefined,
      );
      logRequestDetails(
        "OLLAMA PROXY REQUEST",
        proxyRequestInfo,
        actualBackendHeaders,
        undefined,
      );
    },

    proxyRes: (
      proxyRes: ProxyResponse,
      req: IncomingMessage,
      res: ServerResponse,
    ): void => {
      const expressReq = req as Request;
      const contentType = proxyRes.headers["content-type"];
      logger.debug(
        `[OLLAMA PROXY RESPONSE] Status: ${proxyRes.statusCode} (${contentType ?? "N/A"}) for ${expressReq.method} ${expressReq.originalUrl}`,
      );
      logger.debug(`[OLLAMA PROXY RESPONSE] Headers received from backend:`);
      logger.debugJson("headers:", redactHeaders(proxyRes.headers));

      if (
        typeof contentType === "string" &&
        (contentType.includes("application/x-ndjson") ||
          contentType.includes("text/event-stream"))
      ) {
        res.setHeader("Content-Type", contentType);
        res.setHeader("Transfer-Encoding", "chunked");
      }
    },

    error: (
      err: Error & { code?: string },
      req: IncomingMessage,
      res: ServerResponse,
    ): void => {
      const expressReq = req as Request;
      logger.error(
        `[OLLAMA PROXY] Error proxying ${expressReq.originalUrl}: ${describeError(err)}`,
      );

      if (!res.headersSent) {
        if (err.code === "ECONNREFUSED") {
          res.statusCode = 503;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              error: "Service Unavailable",
              message: `Cannot connect to Ollama backend at ${OLLAMA_EFFECTIVE_BACKEND_URL}. Ensure Ollama is running.`,
            }),
          );
        } else {
          res.statusCode = 502;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              error: "Bad Gateway",
              message: `Ollama Proxy Error: ${err.message}`,
            }),
          );
        }
      } else if (!res.writableEnded) {
        res.end();
      }
    },
  },
};

const ollamaProxy = createProxyMiddleware(
  ollamaProxyOptions as Parameters<typeof createProxyMiddleware>[0],
);

export default ollamaProxy;
