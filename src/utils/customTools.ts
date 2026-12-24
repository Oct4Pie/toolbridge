import {
  isRecord,
  type UnknownRecord,
} from "../translation/utils/typeGuards.js";

import type { Response } from "express";

function toolName(tool: unknown): string | undefined {
  if (!isRecord(tool)) {
    return undefined;
  }
  const inner = tool["type"] === "custom" ? tool["custom"] : tool["function"];
  return isRecord(inner) && typeof inner["name"] === "string"
    ? inner["name"]
    : undefined;
}

function grammarHint(format: unknown): string {
  if (!isRecord(format) || format["type"] !== "grammar") {
    return "";
  }
  const grammar = isRecord(format["grammar"]) ? format["grammar"] : format;
  const syntax =
    typeof grammar["syntax"] === "string" ? grammar["syntax"] : "lark";
  return typeof grammar["definition"] === "string"
    ? `\nThe input must match this ${syntax} grammar:\n${grammar["definition"]}`
    : "";
}

function shimTool(custom: UnknownRecord): UnknownRecord {
  const description =
    typeof custom["description"] === "string" ? custom["description"] : "";
  return {
    type: "function",
    function: {
      name: custom["name"],
      description: `${description}${grammarHint(custom["format"])}`.trim(),
      parameters: {
        type: "object",
        properties: {
          input: { type: "string", description: "Raw input for the tool" },
        },
        required: ["input"],
      },
    },
  };
}

function shimHistory(messages: unknown): void {
  if (!Array.isArray(messages)) {
    return;
  }
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message["tool_calls"])) {
      continue;
    }
    message["tool_calls"] = message["tool_calls"].map((call: unknown) =>
      isRecord(call) && call["type"] === "custom" && isRecord(call["custom"])
        ? {
            id: call["id"],
            type: "function",
            function: {
              name: call["custom"]["name"],
              arguments: JSON.stringify({ input: call["custom"]["input"] }),
            },
          }
        : call,
    );
  }
}

function applyAllowedTools(body: UnknownRecord): void {
  const choice = body["tool_choice"];
  if (!isRecord(choice) || choice["type"] !== "allowed_tools") {
    return;
  }
  const allowed = isRecord(choice["allowed_tools"])
    ? choice["allowed_tools"]
    : {};
  const names = new Set(
    (Array.isArray(allowed["tools"]) ? allowed["tools"] : []).map(toolName),
  );
  if (Array.isArray(body["tools"])) {
    body["tools"] = body["tools"].filter((tool) => names.has(toolName(tool)));
  }
  body["tool_choice"] = allowed["mode"] === "required" ? "required" : "auto";
}

/**
 * Narrows `allowed_tools` and, unless the backend gets tools natively,
 * replaces custom (free-form) tools with one-string-argument functions.
 * Returns the names of replaced tools so replies can be mapped back.
 */
export function normalizeCustomTools(
  body: UnknownRecord,
  native: boolean,
): Set<string> {
  applyAllowedTools(body);
  const shimmed = new Set<string>();
  if (native) {
    return shimmed;
  }
  // The history can have calls to tools that this request doesn't offer.
  shimHistory(body["messages"]);
  if (!Array.isArray(body["tools"])) {
    return shimmed;
  }
  body["tools"] = body["tools"].map((tool: unknown) => {
    if (!isRecord(tool) || tool["type"] !== "custom") {
      return tool;
    }
    const custom = isRecord(tool["custom"]) ? tool["custom"] : {};
    shimmed.add(String(custom["name"]));
    return shimTool(custom);
  });
  if (shimmed.size === 0) {
    return shimmed;
  }
  const choice = body["tool_choice"];
  if (isRecord(choice) && choice["type"] === "custom") {
    const custom = isRecord(choice["custom"]) ? choice["custom"] : {};
    body["tool_choice"] = {
      type: "function",
      function: { name: custom["name"] },
    };
  }
  return shimmed;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function unwrapInput(args: unknown): string {
  const parsed: unknown =
    typeof args === "string" ? (safeParse(args) ?? args) : args;
  if (isRecord(parsed) && "input" in parsed) {
    const input = parsed["input"];
    return typeof input === "string" ? input : JSON.stringify(input);
  }
  return typeof parsed === "string" ? parsed : JSON.stringify(parsed ?? "");
}

function rewriteCalls(calls: unknown, names: Set<string>): unknown {
  if (!Array.isArray(calls)) {
    return calls;
  }
  return calls.map((call: unknown) => {
    if (!isRecord(call) || !isRecord(call["function"])) {
      return call;
    }
    const fn = call["function"];
    if (typeof fn["name"] !== "string" || !names.has(fn["name"])) {
      return call;
    }
    const { function: _fn, ...rest } = call;
    return {
      ...rest,
      type: "custom",
      custom: { name: fn["name"], input: unwrapInput(fn["arguments"]) },
    };
  });
}

function rewriteChoices(choices: unknown, names: Set<string>): void {
  if (!Array.isArray(choices)) {
    return;
  }
  for (const choice of choices) {
    if (!isRecord(choice)) {
      continue;
    }
    const target = isRecord(choice["message"])
      ? choice["message"]
      : choice["delta"];
    if (isRecord(target) && target["tool_calls"] !== undefined) {
      target["tool_calls"] = rewriteCalls(target["tool_calls"], names);
    }
  }
}

export function toCustomToolResponse<T>(response: T, names: Set<string>): T {
  if (names.size > 0 && isRecord(response)) {
    rewriteChoices(response["choices"], names);
  }
  return response;
}

function rewriteEvent(event: string, names: Set<string>): string {
  const match = /^data: (.*)$/s.exec(event);
  if (!match?.[1] || match[1] === "[DONE]") {
    return event;
  }
  const chunk = safeParse(match[1]);
  if (!isRecord(chunk) || !Array.isArray(chunk["choices"])) {
    return event;
  }
  rewriteChoices(chunk["choices"], names);
  return `data: ${JSON.stringify(chunk)}`;
}

/** Rewrites streamed calls to shimmed tools back into custom tool calls. */
export function useCustomToolStream(res: Response, names: Set<string>): void {
  if (names.size === 0) {
    return;
  }
  const write = res.write.bind(res) as (chunk: string) => boolean;
  const end = res.end.bind(res) as (...args: unknown[]) => Response;
  let pending = "";

  res.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    pending += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    const events = pending.split("\n\n");
    pending = events.pop() ?? "";
    const callback = rest.find((arg) => typeof arg === "function");
    const ok =
      events.length === 0 ||
      write(events.map((e) => `${rewriteEvent(e, names)}\n\n`).join(""));
    (callback as (() => void) | undefined)?.();
    return ok;
  }) as Response["write"];

  res.end = ((...args: unknown[]): Response => {
    const [chunk] = args;
    if (typeof chunk === "string" || Buffer.isBuffer(chunk)) {
      pending += chunk.toString();
      args.shift();
    }
    if (pending !== "") {
      write(rewriteEvent(pending, names));
      pending = "";
    }
    return end(...args);
  }) as Response["end"];
}
