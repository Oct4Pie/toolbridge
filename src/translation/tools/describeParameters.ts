import { allowedTypes } from "../../parsers/xml/core/declaredTypes.js";
import { isRecord } from "../utils/typeGuards.js";

import type { OpenAIFunction } from "../../types/index.js";

type Schema = Record<string, unknown>;

const MAX_EXAMPLE_FIELDS = 3;
// A schema can contain itself.
const MAX_EXAMPLE_INDENT = 14;
const MAX_EXAMPLE_DEPTH = 6;

const escapeText = (text: string): string =>
  text.replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const typeLabel = (schema: Schema, root: Schema): string => {
  const declared = schema["type"];
  const names =
    typeof declared === "string"
      ? [declared]
      : Array.isArray(declared)
        ? declared
        : [...allowedTypes(schema, root).keys()];
  return names.join(" | ") || "any";
};

/** The schema, if it says more than the type and the description do. */
const schemaLine = (schema: Schema): string => {
  const { description: _description, title: _title, ...rest } = schema;
  return Object.keys(rest).some((key) => key !== "type")
    ? `\n        <schema>${JSON.stringify(rest)}</schema>`
    : "";
};

/** Each parameter as the prompt describes it, and what its schema refers to. */
export const describeParameters = (
  parameters: OpenAIFunction["parameters"],
): string => {
  const required = new Set(parameters.required ?? []);
  const lines = Object.entries(parameters.properties).map(([name, value]) => {
    const schema = isRecord(value) ? value : {};
    const description =
      typeof schema["description"] === "string"
        ? schema["description"]
        : "No description";
    return `      <parameter name="${name}" type="${typeLabel(schema, parameters)}" required="${required.has(name)}">
        <description>${escapeText(description)}</description>${schemaLine(schema)}
      </parameter>`;
  });

  const { $defs, definitions } = parameters;
  if (JSON.stringify(parameters.properties).includes('"$ref"')) {
    lines.push(
      `      <definitions>${JSON.stringify({ $defs, definitions })}</definitions>`,
    );
  }
  return lines.join("\n");
};

type Fields = Array<[name: string, schema: unknown]>;

/** The required fields of an object, or the first few if none are. */
const exampleFields = (schema: Schema): Fields => {
  const properties = isRecord(schema["properties"]) ? schema["properties"] : {};
  const required = Array.isArray(schema["required"]) ? schema["required"] : [];
  const fields = Object.entries(properties);
  const needed = fields.filter(([name]) => required.includes(name));
  return needed.length > 0 ? needed : fields.slice(0, MAX_EXAMPLE_FIELDS);
};

/** The type to show, its schema, and a value that the schema lists. */
const exampleType = (
  schema: unknown,
  root: Schema,
): { type: string | undefined; found: Schema; listed: unknown } => {
  const types = allowedTypes(schema, root);
  const type = types.has("string")
    ? "string"
    : [...types.keys()].find((name) => name !== "null");
  const found = types.get(type ?? "null") ?? {};
  const listed = Array.isArray(found["enum"])
    ? found["enum"][0]
    : found["const"];
  return { type, found, listed };
};

/** A value that fits the schema: text, or the elements inside it. */
const exampleValue = (schema: unknown, root: Schema): string | Fields => {
  const { type, found, listed } = exampleType(schema, root);
  if (listed !== undefined && typeof listed !== "object") {
    return escapeText(String(listed));
  }
  switch (type) {
    case "number":
      return "42";
    case "boolean":
      return "true";
    case "array":
      return [["item", found["items"]]];
    case "object":
      return exampleFields(found);
    default:
      return "example_value";
  }
};

const exampleElements = (
  fields: Fields,
  root: Schema,
  indent: string,
): string =>
  fields
    .map(([name, schema]) => {
      const value = exampleValue(schema, root);
      const isNested = typeof value !== "string" && value.length > 0;
      const content = isNested
        ? indent.length < MAX_EXAMPLE_INDENT
          ? `${exampleElements(value, root, `${indent}  `)}\n${indent}`
          : ""
        : value;
      return `\n${indent}<${name}>${content}</${name}>`;
    })
    .join("");

/** A call's arguments, to show how they are written. */
export const exampleArguments = (
  parameters: OpenAIFunction["parameters"],
): string => {
  const fields = exampleFields(parameters);
  return fields.length > 0
    ? exampleElements(fields, parameters, "    ").slice(1)
    : "    <!-- No parameters -->";
};

/** The same as JSON: a value, or an object with the required fields. */
export const exampleJson = (
  schema: unknown,
  root: Schema,
  depth = 0,
): unknown => {
  const { type, found, listed } = exampleType(schema, root);
  if (listed !== undefined) {
    return listed;
  }
  const inner = (value: unknown): unknown =>
    exampleJson(value, root, depth + 1);
  const isDeep = depth > MAX_EXAMPLE_DEPTH;
  switch (type) {
    case "number":
      return 42;
    case "boolean":
      return true;
    case "array":
      return isDeep ? [] : [inner(found["items"])];
    case "object":
      return isDeep
        ? {}
        : Object.fromEntries(
            exampleFields(found).map(([name, field]) => [name, inner(field)]),
          );
    default:
      return "example_value";
  }
};
