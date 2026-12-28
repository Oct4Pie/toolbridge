import { isRecord } from "../../../translation/utils/typeGuards.js";
import { toolNameIn } from "../utils/xmlParsing.js";

/** `<parameter name="city">`, or `<parameter><name>city</name><value>`. */
const FIELD =
  /^\s*<(parameter|argument)(?:\s+name=(["'])([\w.-]+)\2\s*>|>\s*<name>\s*([\w.-]+)\s*<\/name>\s*<value>)/;

/** `<call><name>get_time</name>`, `<name>get_time</name>` or `<call name="get_time">`. */
const CALL =
  /^\s*(?:(?:<(call|tool_call)>\s*)?<(name|tool_name)>\s*([\w.:-]+)\s*<\/\2>|<(call|tool_call)\s+name=(["'])([\w.:-]+)\5\s*>)/;

/** Where a closing tag is that one of the same elements or the end follows. */
const lastClose = (text: string, close: string, name: string): number =>
  text.search(new RegExp(`${close}\\s*(?:<${name}[\\s>]|$)`));

/** Arguments that have their names in `<parameter>`, with a tag for each name. */
export const withFieldTags = (inner: string): string => {
  let rest = inner;
  let fields = "";
  while (rest.trim()) {
    const field = FIELD.exec(rest);
    if (!field) {
      return inner;
    }
    const [opening, tag = "", , named, paired] = field;
    const name = named ?? paired ?? "";
    const close = named ? `</${tag}>` : `</value>\\s*</${tag}>`;
    rest = rest.slice(opening.length);
    const end = lastClose(rest, close, tag);
    if (end < 0) {
      return inner;
    }
    fields += `<${name}>${rest.slice(0, end)}</${name}>`;
    rest = rest.slice(end).replace(new RegExp(`^${close}`), "");
  }
  return fields;
};

/** The arguments in `<arguments>`, unless the tool declares a field like that. */
export const withoutList = (
  inner: string,
  schema: Record<string, unknown> | undefined,
): string => {
  const list = /^\s*<(arguments|parameters)>([\s\S]*)<\/\1>\s*$/.exec(inner);
  const [, name = "", args = inner] = list ?? [];
  const properties = schema?.["properties"];
  return isRecord(properties) && Object.hasOwn(properties, name) ? inner : args;
};

/** The arguments in a single `<parameter>`, with an element for each of them. */
export const withoutParameter = (
  fields: Record<string, unknown>,
  schema: Record<string, unknown> | undefined,
): Record<string, unknown> => {
  const [[name, inner] = ["", undefined], ...others] = Object.entries(fields);
  const properties = schema?.["properties"];
  return /^(?:parameter|argument)$/.test(name) &&
    others.length === 0 &&
    isRecord(inner) &&
    isRecord(properties) &&
    !Object.hasOwn(properties, name)
    ? inner
    : fields;
};

/** Calls that have the tool's name in a tag or an attribute of their own. */
export const namedCallsIn = (
  inner: string,
  tools: ReadonlyMap<string, unknown>,
): Array<{ tool: string; inner: string }> => {
  const calls = [];
  let rest = inner;
  while (rest.trim()) {
    const call = CALL.exec(rest);
    const tool = call && toolNameIn(call[3] ?? call[6] ?? "", tools);
    if (!call || !tool) {
      return [];
    }
    rest = rest.slice(call[0].length);
    const tag = call[1] ?? call[4];
    const end = tag ? lastClose(rest, `</${tag}>`, tag) : rest.length;
    if (end < 0) {
      return [];
    }
    const args = rest.slice(0, end);
    if (!/^\s*(?:[<{]|$)/.test(args)) {
      return [];
    }
    calls.push({ tool, inner: args });
    rest = tag ? rest.slice(end + tag.length + 3) : "";
  }
  return calls;
};
