import { isRecord } from "../../../translation/utils/typeGuards.js";
import { elementFinder } from "../utils/elements.js";
import { escapeRegExp } from "../utils/escapeRegExp.js";
import { decodeCdataAndEntities } from "../utils/xmlCleaning.js";

import type { ToolSchemas } from "../../../types/toolbridge.js";

type Schema = Record<string, unknown>;

/** Reads a value whose type isn't declared, from its text alone. */
export type GuessValue = (name: string, raw: string) => unknown;

export const toolSchemasOf = (tools: readonly unknown[]): ToolSchemas => {
  const schemas = new Map<string, Schema>();
  for (const tool of tools) {
    const fn = isRecord(tool) ? tool["function"] : undefined;
    if (
      isRecord(fn) &&
      typeof fn["name"] === "string" &&
      isRecord(fn["parameters"])
    ) {
      schemas.set(fn["name"].toLowerCase(), fn["parameters"]);
    }
  }
  return schemas;
};

const MAX_SCHEMA_DEPTH = 8;

const resolveRef = (ref: string, root: Schema | undefined): unknown =>
  ref.startsWith("#/")
    ? ref
        .slice(2)
        .split("/")
        .reduce<unknown>(
          (node, key) =>
            isRecord(node)
              ? node[key.replace(/~1/g, "/").replace(/~0/g, "~")]
              : undefined,
          root,
        )
    : undefined;

const typeOfValue = (value: unknown): string =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

/** The types a schema allows, each with the schema that describes it. */
export const allowedTypes = (
  schema: unknown,
  root: Schema | undefined,
  depth = 0,
): Map<string, Schema> => {
  const types = new Map<string, Schema>();
  if (!isRecord(schema) || depth > MAX_SCHEMA_DEPTH) {
    return types;
  }
  const declared = schema["type"];
  const names = Array.isArray(declared) ? declared : [declared];
  for (const name of names) {
    if (typeof name === "string") {
      types.set(name === "integer" ? "number" : name, schema);
    }
  }
  if (types.size > 0) {
    return types;
  }
  if (typeof schema["$ref"] === "string") {
    return allowedTypes(resolveRef(schema["$ref"], root), root, depth + 1);
  }
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const options = schema[key];
    for (const option of Array.isArray(options) ? options : []) {
      const optionTypes = allowedTypes(option, root, depth + 1);
      if (optionTypes.size === 0 && key !== "allOf") {
        return new Map(); // One option allows anything.
      }
      for (const [name, found] of optionTypes) {
        if (!types.has(name)) {
          types.set(name, found);
        }
      }
    }
  }
  if (types.size > 0) {
    return types;
  }
  const values = Array.isArray(schema["enum"])
    ? schema["enum"]
    : "const" in schema
      ? [schema["const"]]
      : [];
  for (const value of values) {
    types.set(typeOfValue(value), schema);
  }
  if (types.size === 0 && isRecord(schema["properties"])) {
    types.set("object", schema);
  }
  return types;
};

/** The values a schema lists, in `enum` or `const`. */
const listedValues = (
  schema: unknown,
  root: Schema | undefined,
  depth = 0,
): unknown[] => {
  if (!isRecord(schema) || depth > MAX_SCHEMA_DEPTH) {
    return [];
  }
  const options =
    typeof schema["$ref"] === "string"
      ? [resolveRef(schema["$ref"], root)]
      : [schema["anyOf"], schema["oneOf"], schema["allOf"]].flat();
  return [
    schema["enum"],
    schema["const"],
    options.map((option) => listedValues(option, root, depth + 1)),
  ].flat(2);
};

const MARKUP = /<\/[A-Za-z]|<[A-Za-z][^<>]*\/>|<!(?:--|doctype)/i;

/**
 * The text as the model meant it. A model that writes markup as it is isn't
 * escaping, so an `&amp;` in there belongs to the text.
 */
export const plainText = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<![CDATA[") && trimmed.endsWith("]]>")) {
    return trimmed.replace(
      /<!\[CDATA\[([\s\S]*?)]]>/g,
      (_, inner: string) => inner,
    );
  }
  return MARKUP.test(raw) ? raw : decodeCdataAndEntities(raw);
};

const parseJson = (raw: string): unknown => {
  for (const text of [plainText(raw), raw]) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // Not JSON.
    }
  }
  return undefined;
};

/** Where the element opened before `from` closes, past nested ones of its name. */
const closingTagIndex = (text: string, name: string, from: number): number => {
  const tag = new RegExp(
    `<!\\[CDATA\\[[\\s\\S]*?]]>|<(/?)${escapeRegExp(name)}(?:\\s[^>]*)?>`,
    "g",
  );
  tag.lastIndex = from;
  let depth = 1;
  for (let match = tag.exec(text); match; match = tag.exec(text)) {
    if (match[1] === undefined || match[0].endsWith("/>")) {
      continue;
    }
    depth += match[1] === "/" ? -1 : 1;
    if (depth === 0) {
      return match.index;
    }
  }
  return text.indexOf(`</${name}>`, from);
};

interface Element {
  name: string;
  raw: string;
}

export const elementsOf = (
  text: string,
): { elements: Element[]; rest: string } => {
  const elements: Element[] = [];
  const opening = /<([a-zA-Z0-9_.-]+)[^>]*>/g;
  let rest = "";
  let end = 0;
  for (let match = opening.exec(text); match; match = opening.exec(text)) {
    const name = match[1] ?? "";
    const close = closingTagIndex(text, name, opening.lastIndex);
    if (close < 0) {
      continue;
    }
    rest += text.slice(end, match.index);
    elements.push({ name, raw: text.slice(opening.lastIndex, close) });
    end = text.indexOf(">", close) + 1;
    opening.lastIndex = end;
  }
  return { elements, rest: rest + text.slice(end) };
};

const propertiesOf = (schema: Schema | undefined): Schema => {
  const properties = schema?.["properties"];
  return isRecord(properties) ? properties : {};
};

const fieldSchema = (schema: Schema | undefined, name: string): unknown => {
  const properties = propertiesOf(schema);
  return Object.hasOwn(properties, name)
    ? properties[name]
    : schema?.["additionalProperties"];
};

const NOT_THIS_TYPE = Symbol("not this type");

const readScalar = (text: string, type: string): unknown => {
  const trimmed = text.trim();
  switch (type) {
    case "null":
      return trimmed.toLowerCase() === "null" ? null : NOT_THIS_TYPE;
    case "boolean":
      return /^(?:true|false)$/i.test(trimmed)
        ? trimmed.toLowerCase() === "true"
        : NOT_THIS_TYPE;
    case "number":
      return trimmed !== "" && Number.isFinite(Number(trimmed))
        ? Number(trimmed)
        : NOT_THIS_TYPE;
    default:
      return NOT_THIS_TYPE;
  }
};

/** Whether text that could also be a string is clearly the other type. */
const isClearly = (
  value: unknown,
  type: string,
  raw: string,
  schema: Schema,
): boolean => {
  if (type === "number") {
    return String(value) === raw.trim();
  }
  if (type !== "array" && type !== "object") {
    return true;
  }
  if (raw.trim() === "") {
    return false;
  }
  const { elements } = elementsOf(raw);
  return elements.every(({ name }) =>
    type === "array"
      ? name === "item"
      : Object.hasOwn(propertiesOf(schema), name),
  );
};

/** Reads XML arguments by the types their tool declares. */
export class DeclaredTypeReader {
  constructor(
    private readonly root: Schema | undefined,
    private readonly guess: GuessValue,
  ) {}

  /** Reads each element in `xml` as the field of an object with this schema. */
  readFields(xml: string, schema: Schema | undefined): Record<string, unknown> {
    const fields: Record<string, unknown> = {};
    const properties = propertiesOf(schema);
    const findElement = elementFinder(
      xml,
      (name) => Object.hasOwn(properties, name) && !Object.hasOwn(fields, name),
    );
    let end = 0;
    for (let field = findElement(0); field; field = findElement(end)) {
      const { name, innerStart } = field;
      let { raw } = field;
      end = field.end;
      const declared = fieldSchema(schema, name);
      const types = allowedTypes(declared, this.root);
      if (types.size > 0) {
        const close = closingTagIndex(xml, name, innerStart);
        if (close >= 0) {
          raw = xml.slice(innerStart, close);
          end = xml.indexOf(">", close) + 1;
        }
      }
      const value = this.readValue(name, raw, declared);
      if (!Object.hasOwn(fields, name)) {
        fields[name] = value;
        continue;
      }
      const existing = fields[name];
      if (!Array.isArray(existing)) {
        fields[name] = [existing, value];
      } else if (types.has("array") && Array.isArray(value)) {
        existing.push(...(value as unknown[]));
      } else {
        existing.push(value);
      }
    }
    return fields;
  }

  readValue(name: string, raw: string, schema: unknown): unknown {
    const types = allowedTypes(schema, this.root);
    if (types.size === 0) {
      return this.guess(name, raw);
    }
    const text = plainText(raw);
    for (const type of ["null", "boolean", "number", "array", "object"]) {
      const typeSchema = types.get(type);
      if (!typeSchema) {
        continue;
      }
      const value =
        type === "array"
          ? this.readList(raw, typeSchema)
          : type === "object"
            ? this.readObject(raw, typeSchema)
            : readScalar(text, type);
      if (
        value !== NOT_THIS_TYPE &&
        (!types.has("string") || isClearly(value, type, raw, typeSchema))
      ) {
        return value;
      }
    }
    const list = types.get("array");
    if (list && !types.has("string")) {
      return [this.readValue("item", raw, list["items"])];
    }
    // Only free text can have line breaks around it that belong to it.
    const values = listedValues(schema, this.root);
    return !values.includes(text) && values.includes(text.trim())
      ? text.trim()
      : text;
  }

  private readList(raw: string, schema: Schema): unknown {
    const json = parseJson(raw);
    if (Array.isArray(json)) {
      return json;
    }
    if (raw.trim() === "") {
      return [];
    }
    const { elements, rest } = elementsOf(raw);
    if (elements.length === 0 || rest.trim() !== "") {
      return NOT_THIS_TYPE;
    }
    const items = schema["items"];
    const item = allowedTypes(items, this.root).get("object");
    const properties = propertiesOf(item);
    // The fields of one object, without an element around them.
    if (elements.some(({ name }) => Object.hasOwn(properties, name))) {
      return [this.readValue("item", raw, items)];
    }
    return elements.map(({ name, raw: inner }) =>
      this.readValue(name, inner, items),
    );
  }

  private readObject(raw: string, schema: Schema): unknown {
    const json = parseJson(raw);
    if (isRecord(json)) {
      return json;
    }
    const fields = this.readFields(raw, schema);
    return Object.keys(fields).length > 0 || raw.trim() === ""
      ? fields
      : NOT_THIS_TYPE;
  }
}

/** Reads the text of an argument, as it is, by the type its tool declares. */
export const readDeclared = (
  name: string,
  text: string,
  schema: Schema | undefined,
): unknown =>
  new DeclaredTypeReader(schema, () => text).readValue(
    name,
    `<![CDATA[${text.replaceAll("]]>", "]]]]><![CDATA[>")}]]>`,
    fieldSchema(schema, name),
  );
