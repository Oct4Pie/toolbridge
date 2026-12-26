import {
  parseFunctionCalls,
  readMarkedCalls,
} from "../../formats/knownCalls.js";
import { unwrapFencedArguments } from "../utils/markdownFences.js";

import { buildArgumentsFromXml } from "./ParameterExtractor.js";
import { readRawText, takesRawText } from "./rawText.js";

import type { ToolElement, Wrapper } from "./CallLocator.js";
import type { ExtractedToolCall } from "../../../types/index.js";
import type { Tools } from "../../formats/callFormats.js";

export const readElement = (
  text: string,
  { tool, openEnd, closeStart }: ToolElement,
  { byLowerName, schemas }: Tools,
): ExtractedToolCall => {
  const inner = unwrapFencedArguments(text.slice(openEnd, closeStart));
  const schema = schemas?.get(tool);
  const fields = buildArgumentsFromXml(inner, {
    rawToolNames: new Set(byLowerName.keys()),
    rootToolName: tool,
    schema,
  });
  return {
    name: byLowerName.get(tool) ?? tool,
    arguments: takesRawText(schema)
      ? { input: readRawText(inner, fields) }
      : fields,
  };
};

export const readWrapper = (
  text: string,
  { innerStart, innerEnd, elements, isComplete }: Wrapper,
  tools: Tools,
): ExtractedToolCall[] => {
  const inner = text.slice(innerStart, innerEnd);
  const marked = readMarkedCalls(inner, tools);
  if (marked.length > 0) {
    return marked;
  }
  return elements.length > 0 || !isComplete
    ? elements.map((element) => readElement(text, element, tools))
    : parseFunctionCalls(inner, tools);
};
