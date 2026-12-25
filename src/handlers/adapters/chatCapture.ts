import {
  isRecord,
  type UnknownRecord,
} from "../../translation/utils/typeGuards.js";

import type { Response } from "express";

/**
 * Receives what the chat completions handler writes, so another API format
 * can re-encode it through the returned ChatOutput.
 */
export interface ChatCapture {
  json(status: number, body: unknown): void;
  chunk(chunk: UnknownRecord): void;
  /** Gets the SSE comments, which keep the connection open. */
  comment?(text: string): void;
  done(): void;
}

export interface ChatOutput {
  send(text: string): boolean;
  sendJson(status: number, body: unknown): void;
  end(): void;
}

type Write = (chunk: unknown, ...rest: unknown[]) => boolean;
type End = (...args: unknown[]) => Response;

function dataLines(event: string): string[] {
  return event
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim());
}

function parseJson(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

class SSEReader {
  private pending = "";
  private finished = false;

  constructor(private readonly capture: ChatCapture) {}

  push(text: string): void {
    const events = (this.pending + text).split("\n\n");
    this.pending = events.pop() ?? "";
    events.forEach((event) => this.read(event));
  }

  finish(): void {
    if (this.pending !== "") {
      this.read(this.pending);
      this.pending = "";
    }
    this.markDone();
  }

  markDone(skipCallback = false): void {
    if (!this.finished) {
      this.finished = true;
      if (!skipCallback) {
        this.capture.done();
      }
    }
  }

  private read(event: string): void {
    if (event.startsWith(":")) {
      this.capture.comment?.(`${event}\n\n`);
    }
    for (const data of dataLines(event)) {
      if (data === "[DONE]") {
        this.markDone();
        continue;
      }
      const parsed = parseJson(data);
      if (isRecord(parsed)) {
        this.capture.chunk(parsed);
      }
    }
  }
}

function asText(chunk: unknown): string {
  if (typeof chunk === "string") {
    return chunk;
  }
  return Buffer.isBuffer(chunk) ? chunk.toString("utf8") : "";
}

interface Originals {
  write: Write;
  end: End;
  json: Response["json"];
  passthrough: boolean;
}

function chatOutput(res: Response, original: Originals): ChatOutput {
  return {
    send: (text) => original.write(text),
    sendJson: (status, body) => {
      original.passthrough = true;
      try {
        res.status(status);
        original.json(body);
      } finally {
        original.passthrough = false;
      }
    },
    end: () => {
      if (!res.writableEnded) {
        original.end();
      }
    },
  };
}

export function captureChatOutput(
  res: Response,
  capture: ChatCapture,
): ChatOutput {
  const original: Originals = {
    write: res.write.bind(res) as Write,
    end: res.end.bind(res) as End,
    json: res.json.bind(res),
    passthrough: false,
  };
  const reader = new SSEReader(capture);
  const output = chatOutput(res, original);

  res.json = ((body: unknown) => {
    if (original.passthrough) {
      return original.json(body);
    }
    reader.markDone(true);
    capture.json(res.statusCode, body);
    return res;
  }) as Response["json"];

  res.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    if (original.passthrough) {
      return original.write(chunk, ...rest);
    }
    reader.push(asText(chunk));
    const callback = rest.find((arg) => typeof arg === "function");
    (callback as (() => void) | undefined)?.();
    return res.writableNeedDrain !== true;
  }) as Response["write"];

  res.end = ((chunk?: unknown, ...rest: unknown[]) => {
    if (original.passthrough) {
      return original.end(chunk, ...rest);
    }
    reader.push(asText(chunk));
    reader.finish();
    output.end();
    return res;
  }) as Response["end"];

  return output;
}
