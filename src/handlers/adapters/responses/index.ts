import {
  isRecord,
  type UnknownRecord,
} from "../../../translation/utils/typeGuards.js";
import { captureChatOutput } from "../chatCapture.js";
import { estimateBackendTokens } from "../tokenEstimate.js";

import { fromChatCompletion, toErrorBody } from "./complete.js";
import { ResponsesRequestError, toChatRequest } from "./request.js";
import { newContext } from "./response.js";
import { ResponsesStream } from "./stream.js";

import type { NextFunction, Request, RequestHandler, Response } from "express";

type ChatHandler = (req: Request, res: Response, next: NextFunction) => unknown;

function sendError(
  res: Response,
  status: number,
  message: string,
  extra: { param?: string | null; code?: string | null } = {},
): void {
  res.status(status).json({
    error: {
      message,
      type: status >= 500 ? "server_error" : "invalid_request_error",
      param: extra.param ?? null,
      code: extra.code ?? null,
    },
  });
}

function convert(
  req: Request,
  res: Response,
): ReturnType<typeof toChatRequest> | undefined {
  try {
    return toChatRequest(req.body);
  } catch (error: unknown) {
    if (!(error instanceof ResponsesRequestError)) {
      throw error;
    }
    sendError(res, error.status, error.message, error);
    return undefined;
  }
}

const NO_CHOICES = {
  error: { message: "Backend returned no choices", code: "server_error" },
};

function hasChoices(body: unknown): boolean {
  return (
    isRecord(body) &&
    Array.isArray(body["choices"]) &&
    body["choices"].length > 0
  );
}

/** Serves POST /v1/responses by running the request through `chat`. */
export function responsesHandler(chat: ChatHandler): RequestHandler {
  return async (req, res, next) => {
    const conversion = convert(req, res);
    if (!conversion) {
      return;
    }
    const ctx = newContext(req.body as UnknownRecord, conversion.tools);
    let stream: ResponsesStream | undefined;
    const out = captureChatOutput(res, {
      json: (status, body) => {
        if (status < 400 && hasChoices(body)) {
          out.sendJson(status, fromChatCompletion(ctx, body));
        } else if (status < 400) {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          out.sendJson(502, toErrorBody(502, NO_CHOICES));
        } else if (stream && res.headersSent) {
          stream.fail(toErrorBody(status, body).error.message);
        } else {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          out.sendJson(status, toErrorBody(status, body));
        }
      },
      chunk: (chunk) => stream?.chunk(chunk),
      comment: (text) => {
        if (!res.writableEnded) {
          out.send(text);
        }
      },
      done: () => stream?.done(),
    });
    if (conversion.body["stream"] === true) {
      stream = new ResponsesStream(ctx, out);
    }
    req.body = conversion.body;
    await chat(req, res, next);
  };
}

export const inputTokensHandler: RequestHandler = async (req, res) => {
  const conversion = convert(req, res);
  if (!conversion) {
    return;
  }
  res.json({
    object: "response.input_tokens",
    input_tokens: await estimateBackendTokens(conversion.body, req.headers),
  });
};

export const storedResponseHandler: RequestHandler = (req, res) => {
  sendError(
    res,
    404,
    `No response found with id '${String(req.params["id"])}'. ToolBridge does not store responses.`,
    { code: "not_found" },
  );
};
