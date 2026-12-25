import { logger } from "../../logging/index.js";
import {
  isRecord,
  type UnknownRecord,
} from "../../translation/utils/typeGuards.js";
import { acceptLateErrors } from "../../utils/http/errorResponseHandler.js";
import chatCompletionsHandler from "../chatHandler.js";

import { MessagesRequestError, toChatRequest } from "./anthropicRequest.js";
import { anthropicError, toMessage } from "./anthropicResponse.js";
import { MessageStream } from "./anthropicStream.js";
import { captureChatOutput, type ChatOutput } from "./chatCapture.js";
import { thinkingFor, withThinking } from "./thinking.js";
import { estimateBackendTokens, estimateTokens } from "./tokenEstimate.js";

import type { NextFunction, Request, Response } from "express";

const PING_MS = 10_000;

function isError(status: number, body: unknown): boolean {
  return (
    status >= 400 ||
    (isRecord(body) && body["error"] !== undefined && !body["choices"])
  );
}

/** Keeps late setHeader calls from throwing once pings have started the body. */
function guardHeaders(res: Response): void {
  const setHeader = res.setHeader.bind(res);
  res.setHeader = ((name: string, value: number | string | string[]) =>
    res.headersSent ? res : setHeader(name, value)) as Response["setHeader"];
}

function streamSink(res: Response, output: () => ChatOutput) {
  return {
    open: () => {
      if (!res.headersSent) {
        res.status(200);
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
      }
    },
    send: (text: string) => {
      output().send(text);
    },
  };
}

function encodeAnthropic(
  res: Response,
  request: UnknownRecord,
  inputEstimate: number,
  streaming: boolean,
): void {
  const model = String(request["model"]);
  const thinkingOf = thinkingFor(request);
  let output: ChatOutput | undefined;
  const stream = streaming
    ? new MessageStream(
        streamSink(res, () => output as ChatOutput),
        model,
        inputEstimate,
        thinkingOf,
      )
    : undefined;
  const timer = stream ? setInterval(() => stream.ping(), PING_MS) : undefined;
  const stop = (): void => clearInterval(timer);
  res.once("close", stop);
  if (stream) {
    guardHeaders(res);
    acceptLateErrors(res);
  }

  output = captureChatOutput(res, {
    json: (status, body) => {
      stop();
      if (stream?.started) {
        stream.fail(status, body);
        output?.end();
      } else if (isError(status, body)) {
        output?.sendJson(
          status >= 400 ? status : 502,
          anthropicError(status, body),
        );
      } else {
        const message = toMessage(body, model, inputEstimate);
        output?.sendJson(200, withThinking(message, body, thinkingOf));
      }
    },
    chunk: (chunk) => stream?.chunk(chunk),
    done: () => {
      stop();
      stream?.end();
      output?.end();
    },
  });
}

/**
 * Rewrites errors sent before the request is converted (bad key, malformed or
 * oversized body) so Anthropic clients can read them. Mount it before auth.
 */
export function anthropicErrors(
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  const json = res.json.bind(res);
  res.json = ((body: unknown) =>
    json(
      res.statusCode >= 400 && !(isRecord(body) && body["type"] === "error")
        ? anthropicError(res.statusCode, body)
        : body,
    )) as Response["json"];
  next();
}

/**
 * Converts an Anthropic Messages request in place and re-encodes the chat
 * handler's reply. Used before chatCompletionsHandler or the gateway chat route.
 */
export function prepareMessages(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const body = isRecord(req.body) ? req.body : {};
  let chatBody: Record<string, unknown>;
  try {
    chatBody = toChatRequest(body);
  } catch (error) {
    if (!(error instanceof MessagesRequestError)) {
      throw error;
    }
    res.status(400).json(anthropicError(400, error.message));
    return;
  }
  const apiKey = req.headers["x-api-key"];
  if (!req.headers.authorization && typeof apiKey === "string" && apiKey) {
    req.headers.authorization = `Bearer ${apiKey}`;
  }
  logger.debug("[MESSAGES] Converted request:", chatBody);
  encodeAnthropic(
    res,
    body,
    estimateTokens(chatBody["messages"], chatBody["tools"]),
    chatBody["stream"] === true,
  );
  req.body = chatBody;
  next();
}

export async function messagesHandler(
  req: Request,
  res: Response,
): Promise<void> {
  let converted = false;
  prepareMessages(req, res, () => {
    converted = true;
  });
  if (converted) {
    await chatCompletionsHandler(req, res);
  }
}

export async function countTokensHandler(
  req: Request,
  res: Response,
): Promise<void> {
  const body = isRecord(req.body) ? req.body : {};
  let chatBody: Record<string, unknown>;
  try {
    chatBody = toChatRequest(body);
  } catch (error) {
    if (!(error instanceof MessagesRequestError)) {
      throw error;
    }
    res.status(400).json(anthropicError(400, error.message));
    return;
  }
  res.json({
    input_tokens: await estimateBackendTokens(chatBody, req.headers),
  });
}
