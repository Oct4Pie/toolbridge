import { isDeepStrictEqual } from "node:util";

import { findBalancedElement } from "../parsers/xml/core/XmlBalancer.js";

import {
  probesFor,
  protocols,
  requestBody,
  type Call,
  type Probe,
  type ProbeMode,
  type Protocol,
} from "./probes.js";
import { decode, object, string, type Observation } from "./wire.js";

export const suite = "doctor/1";
export type Verdict =
  | "pass"
  | "server/parser bug"
  | "model failure"
  | "inconclusive"
  | "unsupported";
export interface Result {
  id: string;
  verdict: Verdict;
  detail: string;
  control: "unneeded" | "pass" | "fail" | "unavailable";
  ms: number;
}
export interface Report {
  suite: typeof suite;
  model: string;
  startedAt: string;
  results: Result[];
}

interface Options {
  url: string;
  model?: string;
  timeout?: number;
  key?: string;
  protocols?: readonly Protocol[];
  onResult?: (result: Result) => void;
}

const paths = {
  chat: "/chat/completions",
  responses: "/responses",
  messages: "/messages",
};

export function endpoint(base: string, path: string): URL {
  const url = new URL(base);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "Provide an HTTP(S) server base URL without credentials, query or fragment.",
    );
  }
  url.pathname =
    url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1" + path;
  return url;
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

function headers(key?: string, protocol?: Protocol): Headers {
  const result = new Headers({ "content-type": "application/json" });
  if (key) {
    if (protocol === "messages") {
      result.set("x-api-key", key);
    } else {
      result.set("authorization", `Bearer ${key}`);
    }
  }
  if (protocol === "messages") {
    result.set("anthropic-version", "2023-06-01");
  }
  return result;
}

async function boundedText(response: Response): Promise<string> {
  if (!response.body) {
    throw new Error("Empty response body");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let body = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        return body + decoder.decode();
      }
      total += value.length;
      if (total > 1048576) {
        throw new Error("Response exceeds 1 MiB");
      }
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

interface Target extends Options {
  protocol: Protocol;
  model: string;
  server: Server;
}

interface Server {
  /** The models it lists, if it does. */
  models: string[];
  /** It accepted a request, so the URL, model and key are right. */
  accepted: boolean;
  /** Why every check would fail. */
  mistake?: string | undefined;
}

const refusedKey = (key?: string) =>
  key
    ? "The server refused the key in TOOLBRIDGE_DOCTOR_API_KEY (HTTP 401)."
    : "The server needs an API key (HTTP 401). Set TOOLBRIDGE_DOCTOR_API_KEY.";

function saysModelIsMissing(status: number, body: string, model: string) {
  const name = model.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  return (
    [400, 404].includes(status) &&
    new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(body) &&
    /not.?found|not exist|invalid.?model/i.test(body)
  );
}

/** Explains a refusal that has nothing to do with the check that got it. */
function setupMistake(
  { model, key, server }: Target,
  status: number,
  body: string,
): string | undefined {
  if (status === 401) {
    return refusedKey(key);
  }
  if (
    server.models.includes(model) ||
    !saysModelIsMissing(status, body, model)
  ) {
    return undefined;
  }
  const shown = server.models.slice(0, 20).map((id) => JSON.stringify(id));
  const more = server.models.length - shown.length;
  return (
    `The server has no model ${JSON.stringify(model)}.` +
    (shown.length
      ? ` It lists ${shown.join(", ")}${more ? ` and ${more} more` : ""}.`
      : "")
  );
}

async function send(options: Target, probe: Probe, mode: ProbeMode) {
  const { protocol, model } = options;
  const response = await fetch(endpoint(options.url, paths[protocol]), {
    method: "POST",
    headers: headers(options.key, protocol),
    body: JSON.stringify(requestBody(protocol, model, probe, mode)),
    redirect: "error",
    signal: AbortSignal.timeout(options.timeout ?? 45_000),
  });
  if (!response.ok) {
    if (options.server.accepted) {
      await response.body?.cancel();
      throw new HttpError(response.status);
    }
    const body = await boundedText(response).catch(() => "");
    options.server.mistake = setupMistake(options, response.status, body);
    throw new HttpError(response.status);
  }
  options.server.accepted = true;
  return decode(protocol, mode.stream, await boundedText(response));
}

function normalize(call: Call): Call {
  if (call.custom || typeof call.args !== "string") {
    return call;
  }
  return { ...call, args: JSON.parse(call.args) as unknown };
}

function equalCalls(calls: Call[], required: Call[]): boolean {
  const available = [...calls];
  for (const expected of required) {
    const index = available.findIndex((call) =>
      isDeepStrictEqual(call, expected),
    );
    if (index < 0) {
      return false;
    }
    available.splice(index, 1);
  }
  return available.length === 0;
}

function qwenXmlCall(body: string, probe: Probe): Call[] {
  const fn = /^\s*<function=([\w.-]+)>([\s\S]*)<\/function>\s*$/.exec(body);
  if (!fn?.[1] || !fn[2]) {
    return [];
  }
  const expected = probe.expected.find((call) => call.name === fn[1]);
  if (!expected || expected.custom) {
    return [];
  }
  const input = fn[2];
  const pattern = /<parameter=([\w.-]+)>([\s\S]*?)<\/parameter>/g;
  if (input.replace(pattern, "").trim()) {
    return [];
  }
  const parameters = [...input.matchAll(pattern)];
  const args = Object.fromEntries(
    parameters.map(([, key, raw]) => {
      const value = (raw ?? "").trim();
      // XML parameters are strings by default. Parse JSON only for a non-string schema example.
      if (typeof object(expected.args)[key ?? ""] === "string") {
        return [key, value];
      }
      try {
        return [key, JSON.parse(value) as unknown];
      } catch {
        return [key, value];
      }
    }),
  );
  return Object.keys(args).length === parameters.length
    ? [{ ...expected, args }]
    : [];
}

function jsonCalls(value: string, probe: Probe): Call[] {
  try {
    const decoded: unknown = JSON.parse(value);
    return (Array.isArray(decoded) ? decoded : [decoded]).map((item) => {
      const node = object(item);
      const fn = object(node["function"] ?? item);
      const name = string(fn["name"]);
      const matching = probe.expected.find((call) => call.name === name);
      const args = fn["arguments"] ?? fn["parameters"] ?? fn["input"];
      return normalize({
        name,
        args,
        ...(matching?.custom ? { custom: true } : {}),
        ...(matching?.namespace ? { namespace: matching.namespace } : {}),
      });
    });
  } catch {
    return [];
  }
}

function inlineCalls(text: string, probe: Probe): Call[] {
  const results: Call[] = [];
  for (const tag of ["tool_call", "function_call"]) {
    let start = 0;
    let region;
    while ((region = findBalancedElement(text, tag, start))) {
      const body = text.slice(region.openEnd, region.closeStart);
      results.push(...jsonCalls(body, probe), ...qwenXmlCall(body, probe));
      start = region.end;
    }
  }
  return results.length
    ? results
    : jsonCalls(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ""), probe);
}

function successStop(protocol: Protocol, calls: boolean): string {
  if (protocol === "responses") {
    return "completed";
  }
  if (protocol === "messages") {
    return calls ? "tool_use" : "end_turn";
  }
  return calls ? "tool_calls" : "stop";
}

type Finding = { verdict?: Verdict; detail: string };

function safeStop(stop: string): string {
  return /^[a-z_]{1,32}$/.test(stop) ? stop : "missing or unrecognized";
}

function validatedCalls(got: Observation): Call[] | Finding {
  let calls: Call[];
  try {
    calls = got.calls.map(normalize);
  } catch {
    return { detail: "malformed JSON arguments in a structured call" };
  }
  if (
    calls.some(
      (call) =>
        !call.custom &&
        (!call.args ||
          typeof call.args !== "object" ||
          Array.isArray(call.args)),
    )
  ) {
    return { detail: "structured function arguments are not a JSON object" };
  }
  return calls;
}

function callMismatch(
  calls: Call[],
  probe: Probe,
  got: Observation,
): string | undefined {
  if (calls.length && !probe.expected.length) {
    return "unexpected structured call";
  }
  if (
    calls.some(
      (call) => !probe.expected.some((expected) => expected.name === call.name),
    )
  ) {
    const wrongCase = calls.some((call) =>
      probe.expected.some(
        (expected) => expected.name.toLowerCase() === call.name.toLowerCase(),
      ),
    );
    return wrongCase
      ? "structured call name has wrong case"
      : "structured call used an undeclared or wrong tool";
  }
  if (!equalCalls(calls, probe.expected)) {
    if (!calls.length && !got.text.trim() && got.tokens > 0) {
      return "empty output despite reported completion tokens";
    }
    return calls.length === probe.expected.length
      ? "structured arguments or tool shape mismatch"
      : "structured call count mismatch";
  }
  return undefined;
}

function findLeak(probe: Probe, got: Observation): Finding | undefined {
  if (!probe.expected.length || got.calls.length) {
    return undefined;
  }
  for (const [channel, value] of [
    ["content", got.text],
    ["reasoning", got.reasoning],
  ] as const) {
    if (equalCalls(inlineCalls(value, probe), probe.expected)) {
      return {
        verdict: "server/parser bug",
        detail: `expected call found in ${channel} instead of structured tool calls`,
      };
    }
  }
  return undefined;
}

export function inspect(
  protocol: Protocol,
  probe: Probe,
  got: Observation,
): Finding {
  if (!got.complete) {
    return {
      verdict: "server/parser bug",
      detail: "stream ended without its terminal event",
    };
  }
  if (["length", "max_tokens", "incomplete"].includes(got.stop)) {
    return { detail: "generation hit an output limit" };
  }
  const leak = findLeak(probe, got);
  if (leak) {
    return leak;
  }
  const calls = validatedCalls(got);
  if (!Array.isArray(calls)) {
    return calls;
  }
  const mismatch = callMismatch(calls, probe, got);
  if (mismatch) {
    return { detail: mismatch };
  }
  if (probe.reply && got.text.trim() !== probe.reply) {
    return { detail: "text reply mismatch" };
  }
  const stop = successStop(protocol, calls.length > 0);
  return got.stop === stop
    ? { verdict: "pass", detail: "expected output and stop reason" }
    : {
        verdict: "server/parser bug",
        detail: `expected stop reason ${stop}; received ${safeStop(got.stop)}`,
      };
}

function promptControl(probe: Probe, got: Observation): boolean {
  return probe.reply
    ? !got.calls.length && got.text.trim() === probe.reply
    : equalCalls(inlineCalls(got.text, probe), probe.expected);
}

function sameWrongIntent(
  probe: Probe,
  raw: Observation,
  control: Observation,
): boolean {
  if (probe.reply) {
    return (
      !raw.calls.length &&
      raw.text.trim() !== "" &&
      raw.text.trim() === control.text.trim()
    );
  }
  const observed = inlineCalls(control.text, probe);
  try {
    return (
      observed.length > 0 && equalCalls(observed, raw.calls.map(normalize))
    );
  } catch {
    return false;
  }
}

function requestFailure(error: unknown): { verdict: Verdict; detail: string } {
  const failure = (verdict: Verdict, detail: string) => ({ verdict, detail });
  if (error instanceof HttpError) {
    if ([404, 405, 501].includes(error.status)) {
      return failure("unsupported", error.message);
    }
    if ([400, 415, 422, 500].includes(error.status)) {
      return failure(
        "server/parser bug",
        `probe was rejected: ${error.message}`,
      );
    }
    return failure("inconclusive", error.message);
  }
  if (error instanceof SyntaxError) {
    return failure("server/parser bug", "invalid JSON on the wire");
  }
  return failure(
    "inconclusive",
    `request failed (${error instanceof Error ? error.name : "unknown"})`,
  );
}

async function check(
  options: Target,
  probe: Probe,
  stream: boolean,
): Promise<Result> {
  const { protocol } = options;
  const start = performance.now();
  const id = `${protocol}/${stream ? "sse" : "json"}/${probe.id}`;
  const result = (
    verdict: Verdict,
    detail: string,
    control: Result["control"] = "unneeded",
  ): Result => ({
    id,
    verdict,
    detail,
    control,
    ms: Math.round(performance.now() - start),
  });
  let native: Observation;
  try {
    native = await send(options, probe, { stream });
  } catch (error) {
    const failure = requestFailure(error);
    return result(failure.verdict, failure.detail);
  }
  const finding = inspect(protocol, probe, native);
  if (finding.verdict) {
    return result(finding.verdict, finding.detail);
  }
  try {
    const control = await send(options, probe, {
      stream: false,
      control: true,
    });
    if (
      !control.complete ||
      !control.stop ||
      ["length", "max_tokens", "incomplete"].includes(control.stop)
    ) {
      return result("inconclusive", finding.detail, "unavailable");
    }
    if (promptControl(probe, control)) {
      return result(
        "server/parser bug",
        finding.detail + "; prompt control passed",
        "pass",
      );
    }
    if (sameWrongIntent(probe, native, control)) {
      return result(
        "model failure",
        finding.detail + "; control repeated the same wrong output",
        "fail",
      );
    }
    return result("inconclusive", finding.detail, "fail");
  } catch {
    return result("inconclusive", finding.detail, "unavailable");
  }
}

/** Any answer will do: a server doesn't have to list its models to be checked. */
async function firstContact(options: Options): Promise<Response> {
  const url = endpoint(options.url, "/models");
  const timeout = options.timeout ?? 45_000;
  try {
    return await fetch(url, {
      redirect: "manual",
      headers: headers(options.key),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new Error(
        `${url.origin} did not answer within ${timeout / 1000} seconds. Check --url, or raise --timeout.`,
        { cause: error },
      );
    }
    const { code, message } = object((error as Error).cause);
    throw new Error(
      `Could not reach ${url.origin}: ${string(message) || string(code) || String(error)}. Check --url and that the server is running.`,
      { cause: error },
    );
  }
}

async function listModels(response: Response): Promise<string[]> {
  const models = object(JSON.parse(await boundedText(response)))["data"];
  return Array.isArray(models)
    ? models.map((model) => string(object(model)["id"]))
    : [];
}

async function discoverModel(
  response: Response,
  key?: string,
): Promise<string> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      response.status === 401
        ? refusedKey(key)
        : `Model discovery returned HTTP ${response.status}. Provide --model.`,
    );
  }
  const models = await listModels(response);
  if (models.length !== 1) {
    throw new Error(
      "Provide --model when the server advertises zero or multiple models.",
    );
  }
  if (!models[0]) {
    throw new Error("Could not identify the model. Provide --model.");
  }
  return models[0];
}

function stopOnMistake({ mistake }: Server) {
  if (mistake) {
    throw new Error(mistake);
  }
}

export async function runDoctor(options: Options): Promise<Report> {
  const response = await firstContact(options);
  const model = options.model ?? (await discoverModel(response, options.key));
  const models = options.model
    ? await listModels(response).catch(() => [])
    : [];
  const server: Server = { models: models.filter(Boolean), accepted: false };
  const report: Report = {
    suite,
    model,
    startedAt: new Date().toISOString(),
    results: [],
  };
  for (const protocol of options.protocols ?? protocols) {
    for (const stream of [false, true]) {
      for (const probe of probesFor(protocol)) {
        const result = await check(
          { ...options, protocol, model, server },
          probe,
          stream,
        );
        stopOnMistake(server);
        options.onResult?.(result);
        report.results.push(result);
      }
    }
  }
  return report;
}
