import {
  isRecord,
  type UnknownRecord,
} from "../../translation/utils/typeGuards.js";
import { readDeclared } from "../xml/core/declaredTypes.js";

import { parseJson, type TextReader } from "./TextReader.js";

import type { ExtractedToolCall, ToolSchemas } from "../../types/index.js";

export interface Tools {
  names: string[];
  byLowerName: ReadonlyMap<string, string>;
  schemas?: ToolSchemas | undefined;
}

export const toolsOf = (
  names: string[],
  schemas: ToolSchemas | undefined,
): Tools => ({
  names,
  byLowerName: new Map(names.map((name) => [name.toLowerCase(), name])),
  schemas,
});

type ReadCalls = (text: TextReader, tools: Tools) => ExtractedToolCall[] | null;

/** Reads the calls after an opening tag, which may come before another tag. */
type Reader = (
  text: TextReader,
  tools: Tools,
  readTagged: ReadCalls,
) => ExtractedToolCall[] | null;

/** The calls in `{"tool_calls": [...]}`, a list, or on their own. */
const itemsIn = (value: unknown): unknown[] =>
  isRecord(value) && Array.isArray(value["tool_calls"])
    ? value["tool_calls"]
    : [value].flat();

/** OpenAI's API has the name and the arguments of a call in `function`. */
const functionOf = (item: unknown): unknown =>
  isRecord(item) && isRecord(item["function"]) ? item["function"] : item;

/** Arguments that ended up next to the others, since a bracket came too early. */
const strayArguments = (
  { name: _name, ...call }: UnknownRecord,
  schema: UnknownRecord | undefined,
): UnknownRecord => {
  const declared = schema?.["properties"];
  return Object.fromEntries(
    Object.entries(call).filter(
      ([key]) =>
        !["arguments", "parameters", "id", "type"].includes(key) &&
        isRecord(declared) &&
        Object.hasOwn(declared, key),
    ),
  );
};

const callIn = (
  item: unknown,
  { byLowerName, schemas }: Tools,
): ExtractedToolCall[] => {
  const call = functionOf(item);
  if (!isRecord(call) || typeof call["name"] !== "string") {
    return [];
  }
  const name = byLowerName.get(call["name"].toLowerCase());
  const args = call["arguments"] ?? call["parameters"];
  const values = typeof args === "string" ? parseJson(args) : args;
  if (name === undefined || !isRecord(values)) {
    return [];
  }
  // A tool's definition has a schema there.
  return values["type"] === "object" && isRecord(values["properties"])
    ? []
    : [
        {
          name,
          arguments: {
            ...strayArguments(call, schemas?.get(name.toLowerCase())),
            ...values,
          },
        },
      ];
};

/** What can come between two calls. Models also close a call too often. */
export const BETWEEN_CALLS = /[\s;,}\]]*/y;

/** Calls such as `{"name": "get_time", "arguments": {}}`, alone or in a list. */
export const readJsonCalls = (
  text: TextReader,
  tools: Tools,
  close?: string,
): ExtractedToolCall[] | null => {
  const calls: ExtractedToolCall[] = [];
  while (text.at("{") || text.at("[")) {
    const value = text.json(close);
    if (value === undefined && text.waitFor) {
      return null;
    }
    calls.push(...itemsIn(value).flatMap((item) => callIn(item, tools)));
    text.skip(BETWEEN_CALLS);
  }
  // More of them may follow, unless the reply ends without the closing tag.
  const isOpen = close !== undefined && !text.end(close) && text.hasMore();
  return isOpen || calls.length === 0 ? null : calls;
};

/** Models also write objects without quotes around the names, or with `'`. */
const parseLoosely = (json: string): unknown =>
  parseJson(json) ??
  parseJson(
    json
      .replace(/'/g, '"')
      .replace(/(\w+):/g, '"$1":')
      .replace(/,\s*}/g, "}"),
  );

/** `get_time({"zone": "UTC"})`, with or without the parentheses. */
export const readFunctionCall: ReadCalls = (text, { names }) => {
  const name = text.toolName(names);
  text.space();
  const hasParenthesis = name !== undefined && text.take("(");
  text.space();
  if (name === undefined || !text.at("{")) {
    return null;
  }
  const args = text.json(undefined, parseLoosely);
  if (hasParenthesis && isRecord(args)) {
    text.end(")");
  }
  return isRecord(args) ? [{ name, arguments: args }] : null;
};

const readValue = (
  tool: string,
  field: string,
  value: string,
  { schemas }: Tools,
): unknown => readDeclared(field, value, schemas?.get(tool.toLowerCase()));

/** `<arg_key>city</arg_key><arg_value>Paris</arg_value>`, as GLM writes it. */
const readKeysAndValues = (
  text: TextReader,
  name: string,
  tools: Tools,
  close: string,
): ExtractedToolCall[] | null => {
  const args: Record<string, unknown> = {};
  while (text.take("<arg_key>")) {
    text.waitFor = [close];
    const key = text.until("</arg_key>", ["<arg_value>"])?.trim();
    text.take("<arg_value>");
    const value = text.until("</arg_value>", ["<arg_key>", close]);
    if (key === undefined || value === undefined) {
      return null;
    }
    args[key] = readValue(name, key, value, tools);
  }
  return text.end(close) ? [{ name, arguments: args }] : null;
};

/** A tool's name and its arguments, with what models write around them. */
const readNamedCall = (
  text: TextReader,
  tools: Tools,
  close: string,
): ExtractedToolCall[] | null => {
  if (!text.take("function<｜tool▁sep｜>")) {
    text.take("functions.");
  }
  const name = text.toolName(tools.names);
  if (name === undefined) {
    return null;
  }
  if (text.take(":")) {
    text.skip(/\d+/y);
  }
  text.space();
  for (const separator of [
    "<｜tool▁sep｜>",
    "<|tool_call_argument_begin|>",
    "[ARGS]",
    "```json",
  ]) {
    text.take(separator);
    text.space();
  }
  if (!text.at("{")) {
    return readKeysAndValues(text, name, tools, close);
  }
  const args = text.json(close);
  return isRecord(args) ? [{ name, arguments: args }] : null;
};

/** What is in the tag of a parameter: `zone`, or `"zone" string="true"`. */
const PARAMETER = /^(["']?)(.{1,200}?)\1(?:\s+string="(\w+)")?\s*$/;

const readByKind = (value: string, isString: string | undefined): unknown =>
  isString === "true"
    ? value
    : isString === "false"
      ? parseJson(value)
      : undefined;

interface ParameterTags {
  opening: string;
  closing: string;
  close: string;
  /** Whether the line breaks around a value belong to the format. */
  inLines?: boolean;
}

/** The rest of a call after its opening tag, with a tag for each argument. */
const readParameters = (
  text: TextReader,
  name: string,
  tools: Tools,
  { opening, closing, close, inLines = false }: ParameterTags,
): ExtractedToolCall[] | null => {
  const args: Record<string, unknown> = {};
  text.space();
  while (text.take(opening)) {
    text.waitFor = [close];
    const parameter = PARAMETER.exec(text.until(">") ?? "");
    const written = text.until(closing, [opening, close]);
    if (!parameter || written === undefined) {
      return null;
    }
    const [, , field = "", isString] = parameter;
    const value = inLines
      ? written.replace(/^\n/, "").replace(/\n$/, "")
      : written;
    args[field] =
      readByKind(value, isString) ?? readValue(name, field, value, tools);
  }
  return text.end(close) ? [{ name, arguments: args }] : null;
};

/** `<function=get_time>`, with JSON or with `<parameter=zone>` in it. */
const readFunction: Reader = (text, tools) => {
  const close = "</function>";
  const name = text.toolName(tools.names);
  if (name === undefined || !text.take(">")) {
    return null;
  }
  text.space();
  if (text.at("{")) {
    const json = text.json(close);
    return isRecord(json) ? [{ name, arguments: json }] : null;
  }
  return readParameters(text, name, tools, {
    opening: "<parameter=",
    closing: "</parameter>",
    close,
    inLines: true,
  });
};

/** `<invoke name="get_time">`, with `<parameter name="zone">` in it. */
const readInvoke =
  (prefix: string): Reader =>
  (text, tools) => {
    const quote = ['"', "'"].find((mark) => text.take(mark));
    const name = quote && text.toolName(tools.names);
    return name && text.take(`${quote}>`)
      ? readParameters(text, name, tools, {
          opening: `<${prefix}parameter name=`,
          closing: `</${prefix}parameter>`,
          close: `</${prefix}invoke>`,
        })
      : null;
  };

/** Calls between two tags: in JSON, with tags of their own, or by name. */
const readBlock =
  (close: string): Reader =>
  (text, tools, readTagged) => {
    text.space();
    return text.at("{") || text.at("[")
      ? readJsonCalls(text, tools, close)
      : (readTagged(text, tools) ?? readNamedCall(text, tools, close));
  };

const DSML = "｜DSML｜";

const FORMATS: Array<[opening: string, read: Reader]> = [
  // Qwen, Hermes, GLM
  ["<tool_call>", readBlock("</tool_call>")],
  ["<tool_calls>", readBlock("</tool_calls>")],
  // Qwen Coder, Llama
  ["<function=", readFunction],
  ["<|python_tag|>", readBlock("<|eom_id|>")],
  // MiniMax and others
  ["<function_calls>", readBlock("</function_calls>")],
  ["<function_call>", readBlock("</function_call>")],
  ["<function-call>", readBlock("</function-call>")],
  ["<minimax:tool_call>", readBlock("</minimax:tool_call>")],
  ["<invoke name=", readInvoke("")],
  // DeepSeek, from V3 to V4.1
  ["<｜tool▁calls▁begin｜>", readBlock("<｜tool▁calls▁end｜>")],
  ["<｜tool▁call▁begin｜>", readBlock("<｜tool▁call▁end｜>")],
  [`<${DSML}function_calls>`, readBlock(`</${DSML}function_calls>`)],
  [`<${DSML}tool_calls>`, readBlock(`</${DSML}tool_calls>`)],
  [`<${DSML}invoke name=`, readInvoke(DSML)],
  [`<${DSML} tool_calls>`, readBlock(`</${DSML} tool_calls>`)],
  [`<${DSML} calls>`, readBlock(`</${DSML} calls>`)],
  [`<${DSML} invoke name=`, readInvoke(`${DSML} `)],
  // Kimi
  ["<|tool_calls_section_begin|>", readBlock("<|tool_calls_section_end|>")],
  ["<|tool_call_begin|>", readBlock("<|tool_call_end|>")],
  // Mistral
  ["[TOOL_CALLS]", readBlock("</s>")],
];

export const OPENINGS = FORMATS.map(([opening]) => opening);

/** The calls in a format that starts here with its own tag. */
export const readTagged: ReadCalls = (text, tools) => {
  const format = FORMATS.find(([opening]) => text.take(opening));
  return format ? format[1](text, tools, readTagged) : null;
};
