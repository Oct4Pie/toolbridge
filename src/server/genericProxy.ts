import { createProxyMiddleware } from "http-proxy-middleware";

import { BACKEND_LLM_BASE_URL, BACKEND_MODE } from "../config.js";
import { logger } from "../logging/index.js";
import { describeError } from "../utils/http/errorResponseHandler.js";
import { buildBackendHeaders, redactHeaders } from "../utils/http/index.js";
import { logRequestDetails } from "../utils/http/proxyLogging.js";
import {
  buildProxyRequestInfo,
  collectBackendHeaders,
  getOriginalUrl,
  type ProxyResponse,
} from "../utils/http/proxyUtils.js";
import { addQuery, joinOpenAIApiPath, splitUrl } from "../utils/url/index.js";

import type { NextFunction, Request, Response } from "express";
import type { ClientRequest, IncomingMessage, ServerResponse } from "http";

// The proxy would put the query of a target in front of the path.
const { address: PROXY_TARGET, query: TARGET_QUERY } = splitUrl(
  joinOpenAIApiPath(BACKEND_LLM_BASE_URL),
);

const proxyOptions = {
  target: PROXY_TARGET,
  changeOrigin: true,

  pathRewrite: (path: string, req: IncomingMessage): string => {
    const original = getOriginalUrl(req, path);
    logger.debug(`\n[PROXY] Passing through path: ${original} -> ${path}`);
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
        "CLIENT REQUEST",
        {
          method: expressReq.method,
          headers: expressReq.headers,
          body: expressReq.body,
          ip: expressReq.ip,
          originalUrl: expressReq.originalUrl,
          path: expressReq.path,
        },
        expressReq.headers,
        expressReq.body,
      );

      const clientAuthHeader = expressReq.headers["authorization"];
      const backendHeaders = buildBackendHeaders(
        clientAuthHeader,
        expressReq.headers,
        "proxy",
        BACKEND_MODE,
      );

      Object.keys(backendHeaders).forEach((key) => {
        const value = backendHeaders[key];
        if (value !== undefined) {
          proxyReq.setHeader(key, value);
        }
      });

      const backendUrl = `${new URL(PROXY_TARGET).origin}${proxyReq.path}`;
      const actualBackendHeaders = collectBackendHeaders(proxyReq);
      const proxyRequestInfo = buildProxyRequestInfo(
        expressReq,
        backendUrl,
        expressReq.body,
      );
      logRequestDetails(
        "PROXY REQUEST",
        proxyRequestInfo,
        actualBackendHeaders,
        expressReq.body,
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
        `[PROXY RESPONSE] Status: ${proxyRes.statusCode} (${contentType ?? "N/A"}) for ${expressReq.method} ${expressReq.originalUrl}`,
      );
      logger.debug(`[PROXY RESPONSE] Headers received from backend:`);
      logger.debugJson("headers:", redactHeaders(proxyRes.headers));

      if (
        typeof contentType === "string" &&
        contentType.includes("text/event-stream")
      ) {
        res.setHeader("Content-Type", "text/event-stream");
      }
    },

    error: (
      err: Error & { code?: string },
      _req: IncomingMessage,
      res: ServerResponse,
    ): void => {
      logger.error(`[PROXY] Error: ${describeError(err)}`);

      if (!res.headersSent) {
        if (err.code === "ECONNREFUSED") {
          res.statusCode = 503;
          res.end(
            `Service Unavailable: Cannot connect to backend at ${BACKEND_LLM_BASE_URL}`,
          );
        } else {
          res.statusCode = 502;
          res.end(`Proxy Error: ${err.message}`);
        }
      } else if (!res.writableEnded) {
        res.end();
      }
    },
  },
};

const genericProxy = createProxyMiddleware(
  proxyOptions as Parameters<typeof createProxyMiddleware>[0],
);

export default genericProxy;

const PASSTHROUGH_ROUTES = new Set([
  "POST /embeddings",
  "POST /completions",
  "POST /moderations",
]);

export function restrictProxyRoutes(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (PASSTHROUGH_ROUTES.has(`${req.method} ${req.path}`)) {
    next();
    return;
  }
  logger.warn(`[PROXY] Blocked ${req.method} ${req.originalUrl}`);
  res.status(404).json({
    error: {
      message: "Endpoint not supported by this proxy.",
      type: "invalid_request_error",
      code: "not_found",
    },
  });
}
