import { logger } from "../../logging/index.js";
import { isRecord } from "../../translation/utils/typeGuards.js";

import { CallFinder } from "./callFinder.js";

import type { NextFunction, Request, Response } from "express";

const count = (amount: number, what: string): string =>
  `${amount} ${what}${amount === 1 ? "" : "s"}`;

function toolNames(tools: unknown): string[] {
  return (Array.isArray(tools) ? tools : [])
    .map((tool: unknown) => {
      const fn = isRecord(tool) ? (tool["function"] ?? tool) : undefined;
      return isRecord(fn) ? fn["name"] : undefined;
    })
    .filter((name): name is string => typeof name === "string");
}

/** Gathers what the log says about a reply, from its chat chunks or body. */
class ReplySummary {
  private readonly finder: CallFinder;
  private readonly calls = new Set<unknown>();
  private finish: unknown;
  private failed = false;

  constructor(private readonly tools: string[]) {
    this.finder = new CallFinder(tools);
  }

  add(data: unknown): void {
    if (!isRecord(data)) {
      return;
    }
    this.failed ||= Boolean(data["error"]);
    const choices = Array.isArray(data["choices"]) ? data["choices"] : [data];
    choices.filter(isRecord).forEach((choice, position) => {
      const message = choice["delta"] ?? choice["message"] ?? choice;
      this.finish =
        choice["finish_reason"] ?? choice["done_reason"] ?? this.finish;
      if (isRecord(message)) {
        this.addCalls(message["tool_calls"], choice["index"] ?? position);
        const text = message["content"] ?? choice["response"];
        this.finder.add(typeof text === "string" ? text : "");
      }
    });
  }

  /** The start of a call that the client got as text. */
  get unreadCall(): string | undefined {
    return this.tools.length > 0 && this.calls.size === 0
      ? this.finder.found?.text
      : undefined;
  }

  toString(): string {
    return [
      this.tools.length > 0 && count(this.tools.length, "tool"),
      this.calls.size > 0 && count(this.calls.size, "tool call"),
      this.finish === "length" && "cut off at the token limit",
      this.failed && "failed",
    ]
      .filter(Boolean)
      .map((part) => `, ${String(part)}`)
      .join("");
  }

  private addCalls(calls: unknown, choice: unknown): void {
    for (const call of Array.isArray(calls) ? calls : []) {
      // Only the pieces of one call share an index.
      const id = call?.index ?? call?.id ?? this.calls.size;
      this.calls.add(`${String(choice)}:${String(id)}`);
    }
  }
}

const summaries = new WeakMap<Response, ReplySummary>();

/** Adds a piece of a chat reply, or all of it, to its line in the log. */
export function noteReply(res: Response, data: unknown): void {
  summaries.get(res)?.add(data);
}

/** Logs a line for each request, without its text or the reply's. */
export function requestLog(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const start = performance.now();
  const body = isRecord(req.body) ? req.body : {};
  const summary = new ReplySummary(toolNames(body["tools"]));
  // Quoted, so that a client can't write lines of its own.
  const model = JSON.stringify(String(body["model"]).slice(0, 100));
  const request = `${req.method} ${req.path}`;
  summaries.set(res, summary);
  res.once("close", () => {
    const seconds = `${((performance.now() - start) / 1000).toFixed(1)} s`;
    const outcome = res.writableFinished
      ? `${res.statusCode} in ${seconds}`
      : `the client left after ${seconds}`;
    const type = String(res.getHeader("content-type"));
    const streamed = /event-stream|ndjson/.test(type) ? ", streamed" : "";
    logger.info(
      `[REQUEST] ${new Date().toISOString()} ${request}: ${outcome} (${model}${streamed}${summary})`,
    );
    if (summary.unreadCall) {
      logger.warn(
        `[TOOL CALLS] The reply of ${model} looks like a tool call, since it has ${JSON.stringify(summary.unreadCall)}, but ToolBridge couldn't read it. The client got it as text.`,
      );
    }
  });
  next();
}
