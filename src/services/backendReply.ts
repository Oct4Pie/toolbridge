import { Readable } from "node:stream";

import { AxiosError, type AxiosResponse } from "axios";

import { FORMAT_OLLAMA } from "../handlers/formatDetector.js";
import { logger } from "../logging/index.js";
import { isRecord } from "../translation/utils/typeGuards.js";
import { streamToString } from "../utils/http/index.js";

import type { RequestFormat } from "../types/index.js";

const NOT_STREAMED = "The backend sent a whole reply instead of a stream.";
const OLLAMA_REPLY_FIELDS = ["message", "response", "done"];

/** What the body has in place of a reply, or undefined if it has one. */
function errorIn(body: unknown, format: RequestFormat): unknown {
  if (!isRecord(body)) {
    return body === "" ? "The reply is empty." : body;
  }
  if (body["error"]) {
    return body;
  }
  if (format === FORMAT_OLLAMA) {
    return OLLAMA_REPLY_FIELDS.some((field) => field in body)
      ? undefined
      : body;
  }
  const choices = Array.isArray(body["choices"]) ? body["choices"] : [];
  // OpenRouter puts the error of a provider that failed in the choice.
  return choices.every((choice) => isRecord(choice) && choice["error"])
    ? (choices[0] ?? body)
    : undefined;
}

/** The status in the error itself, such as {"error": {"code": 429}}. */
function statusOf(body: unknown): number {
  const error = isRecord(body) ? body["error"] : undefined;
  const code = isRecord(error) ? Number(error["code"]) : NaN;
  return Number.isInteger(code) && code >= 400 && code < 600 ? code : 502;
}

/** How a stream starts, without taking it out. Empty if nothing comes. */
function startOf(stream: Readable): Promise<string> {
  const events = ["readable", "end", "error", "close"];
  return new Promise((resolve) => {
    const look = (): void => {
      const chunk: Buffer | string | null = stream.read();
      if (chunk === null && !stream.readableEnded && !stream.destroyed) {
        return;
      }
      events.forEach((event) => stream.off(event, look));
      if (chunk !== null) {
        stream.unshift(chunk);
      }
      resolve(chunk?.toString() ?? "");
    };
    events.forEach((event) => stream.on(event, look));
  });
}

/** The body of a streamed reply that turns out to be JSON or a web page. */
async function plainBody(
  response: AxiosResponse<unknown>,
  stream: Readable,
): Promise<unknown> {
  const type = String(response.headers["content-type"] ?? "");
  if (!/json|html/i.test(type)) {
    return undefined;
  }
  const start = (await startOf(stream)).trimStart();
  if (start !== "" && !/^[{<]/.test(start)) {
    return undefined;
  }
  const text =
    start === "" ? "" : await streamToString(stream).catch(() => start);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Some backends answer with status 200 and put the error in the body, and a
 * wrong address can give a web page. Throws what the backend's own error
 * status would have given.
 */
export async function checkReply<T>(
  response: AxiosResponse<T>,
  format: RequestFormat,
): Promise<T> {
  const { data } = response;
  let found: unknown;
  if (!(data instanceof Readable)) {
    found = errorIn(data, format);
  } else if (format !== FORMAT_OLLAMA) {
    const body = await plainBody(response, data);
    found =
      body === undefined ? undefined : (errorIn(body, format) ?? NOT_STREAMED);
  }
  if (found === undefined) {
    return data;
  }
  logger.warn(
    `[BACKEND RESPONSE] Status ${response.status}, but the body isn't a reply.`,
  );
  throw new AxiosError(
    "The backend's reply is an error",
    AxiosError.ERR_BAD_RESPONSE,
    response.config,
    response.request,
    { ...response, status: statusOf(found), data: found },
  );
}
