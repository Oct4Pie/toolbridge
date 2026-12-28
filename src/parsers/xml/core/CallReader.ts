import {
  parseFunctionCalls,
  readMarkedCalls,
} from "../../formats/knownCalls.js";
import { unwrapFencedArguments } from "../utils/markdownFences.js";

import {
  namedCallsIn,
  withFieldTags,
  withoutList,
  withoutParameter,
} from "./namedCalls.js";
import { buildArgumentsFromXml } from "./ParameterExtractor.js";
import { readRawText, takesRawText } from "./rawText.js";

import type { ToolElement, Wrapper } from "./CallLocator.js";
import type { ExtractedToolCall } from "../../../types/index.js";
import type { Tools } from "../../formats/callFormats.js";

const readArguments = (
  tool: string,
  written: string,
  { byLowerName, schemas }: Tools,
): ExtractedToolCall => {
  const schema = schemas?.get(tool);
  const inner = withoutList(unwrapFencedArguments(written), schema);
  const fields = buildArgumentsFromXml(withFieldTags(inner), {
    rawToolNames: new Set(byLowerName.keys()),
    rootToolName: tool,
    schema,
  });
  return {
    name: byLowerName.get(tool) ?? tool,
    arguments: takesRawText(schema)
      ? { input: readRawText(inner, fields) }
      : withoutParameter(fields, schema),
  };
};

export const readElement = (
  text: string,
  { tool, openEnd, closeStart }: ToolElement,
  tools: Tools,
): ExtractedToolCall =>
  readArguments(tool, text.slice(openEnd, closeStart), tools);

export const readWrapper = (
  text: string,
  { innerStart, innerEnd, elements, isComplete }: Wrapper,
  tools: Tools,
): ExtractedToolCall[] => {
  const inner = text.slice(innerStart, innerEnd);
  const marked = readMarkedCalls(inner, tools, isComplete);
  if (marked.length > 0) {
    return marked;
  }
  if (elements.length > 0 || !isComplete) {
    return elements.map((element) => readElement(text, element, tools));
  }
  const named = namedCallsIn(inner, tools.byLowerName);
  return named.length > 0
    ? named.map((call) => readArguments(call.tool, call.inner, tools))
    : parseFunctionCalls(inner, tools);
};
