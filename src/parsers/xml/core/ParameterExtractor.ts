import { logger } from "../../../logging/index.js";
import { isRecord } from "../../../translation/utils/typeGuards.js";
import { escapeRegExp } from "../utils/escapeRegExp.js";
import { decodeCdataAndEntities } from "../utils/xmlCleaning.js";
import { extractNestedObject, parseValue } from "../utils/xmlValueParsing.js";

import { DeclaredTypeReader } from "./declaredTypes.js";

const RAW_TEXT_PARAMS = new Set([
  "code",
  "html",
  "markdown",
  "md",
  "body",
  "content",
]);

interface ArgumentOptions {
  rawToolNames?: Set<string>;
  rootToolName?: string;
  /** The tool's declared parameters. Without them, values are guessed. */
  schema?: Record<string, unknown> | undefined;
}

const guessValue = (
  name: string,
  raw: string,
  options: ArgumentOptions,
): unknown => {
  const lowerName = name.toLowerCase();
  if (RAW_TEXT_PARAMS.has(lowerName)) {
    return decodeCdataAndEntities(raw);
  }
  if (
    options.rawToolNames?.has(lowerName) ||
    (options.rootToolName === "think" &&
      (lowerName === "points" || lowerName === "thoughts"))
  ) {
    return raw;
  }
  if (raw.includes("<![CDATA[")) {
    return decodeCdataAndEntities(raw);
  }
  if (!raw.includes("<") || !raw.includes(">")) {
    return parseValue(raw);
  }
  const nested = extractNestedObject(raw);
  const keys = Object.keys(nested);
  if (keys.length === 0) {
    return decodeCdataAndEntities(raw);
  }
  return keys.length === 1 && Array.isArray(nested["item"])
    ? nested["item"]
    : nested;
};

export const buildArgumentsFromXml = (
  xml: string,
  options: ArgumentOptions = {},
): Record<string, unknown> => {
  const rootToolName = options.rootToolName;

  // Past the start, the tool's name is a tag inside one of its arguments.
  const contentRegex = rootToolName
    ? new RegExp(
        `^\\s*<\\s*${escapeRegExp(rootToolName)}[^>]*>([\\s\\S]*?)<\\/${escapeRegExp(rootToolName)}>`,
        "i",
      )
    : null;

  const contentMatch = contentRegex ? contentRegex.exec(xml) : null;
  const content = contentMatch?.[1] ?? xml;

  const trimmedContent = content.trim();
  if (trimmedContent.startsWith("{") && trimmedContent.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmedContent);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      logger.debug(
        "[XML Parser] JSON parsing failed; falling back to XML parsing",
      );
    }
  }

  const fields = new DeclaredTypeReader(options.schema, (name, raw) =>
    guessValue(name, raw, options),
  ).readFields(content, options.schema);
  // The model's thinking between the arguments, unless it is one of them.
  const properties = options.schema?.["properties"];
  for (const name of ["think", "thinking"]) {
    if (!isRecord(properties) || !Object.hasOwn(properties, name)) {
      delete fields[name];
    }
  }
  return fields;
};
