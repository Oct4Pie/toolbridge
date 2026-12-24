import type { Verdict } from "./doctor.js";

type Json = Record<string, unknown>;

/** The server refused a request. */
export class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

/** The server answered with HTTP 200 and then reported an error. */
export class WireError extends Error {
  /** The server's own code or type, such as 500 or "overloaded_error". */
  readonly code: string;

  constructor(frame: Json) {
    super("The server reported an error after HTTP 200");
    const response = frame["response"] as Json | null | undefined;
    const error = (frame["error"] ?? response?.["error"] ?? frame) as Json;
    this.code = String(error["code"] ?? error["type"] ?? "");
  }
}

function statusVerdict(status: number): Verdict {
  if ([404, 405, 501].includes(status)) {
    return "unsupported";
  }
  return [400, 415, 422, 500].includes(status)
    ? "server/parser bug"
    : "inconclusive";
}

const notTheParser =
  /rate.?limit|overload|unavailable|timeout|quota|billing|auth|permission/i;

/** Judges an error like the HTTP status the server could no longer send. */
function reportedVerdict(code: string): Verdict {
  if (/^[45]\d\d$/.test(code)) {
    return statusVerdict(Number(code));
  }
  return notTheParser.test(code) ? "inconclusive" : "server/parser bug";
}

export function requestFailure(error: unknown): {
  verdict: Verdict;
  detail: string;
} {
  const failure = (verdict: Verdict, detail: string) => ({ verdict, detail });
  if (error instanceof HttpError) {
    const verdict = statusVerdict(error.status);
    return failure(
      verdict,
      verdict === "server/parser bug"
        ? `probe was rejected: ${error.message}`
        : error.message,
    );
  }
  if (error instanceof WireError) {
    const code = /^[\w.-]{1,48}$/.test(error.code) ? ` (${error.code})` : "";
    return failure(
      reportedVerdict(error.code),
      `server reported an error after HTTP 200${code}`,
    );
  }
  if (error instanceof SyntaxError) {
    return failure("server/parser bug", "invalid JSON on the wire");
  }
  return failure(
    "inconclusive",
    `request failed (${error instanceof Error ? error.name : "unknown"})`,
  );
}
