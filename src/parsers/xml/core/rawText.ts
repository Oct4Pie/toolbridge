import { isDeepStrictEqual } from "node:util";

import { isRecord } from "../../../translation/utils/typeGuards.js";

import { elementsOf, plainText } from "./declaredTypes.js";

/** The parameters we give a tool that takes raw text, such as a patch. */
export const RAW_TEXT_PARAMETERS = {
  type: "object",
  properties: { input: { type: "string" } },
  required: ["input"],
};

export const takesRawText = (schema: unknown): boolean =>
  isDeepStrictEqual(schema, RAW_TEXT_PARAMETERS);

const jsonInput = (content: string): unknown => {
  try {
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) ? parsed["input"] : undefined;
  } catch {
    return undefined;
  }
};

/** The text of a call to such a tool, with or without its `<input>` element. */
export const readRawText = (
  content: string,
  fields: Record<string, unknown>,
): string => {
  const json = jsonInput(content);
  if (typeof json === "string") {
    return json;
  }
  // An `<input>` further on is part of the text, for example of an HTML form.
  const isElement =
    /^\s*<input>/.test(content) || elementsOf(content).rest.trim() === "";
  if (isElement && typeof fields["input"] === "string") {
    return fields["input"];
  }
  return plainText(content.replace(/^[ \t]*\r?\n|\r?\n[ \t]*$/g, ""));
};
