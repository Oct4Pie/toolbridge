import { elementFinder } from "./elements.js";
import { escapeRegExp } from "./escapeRegExp.js";

const WHOLE_FENCE = /^\s*```[\w+#.-]*[ \t]*\n([\s\S]*?)\n?[ \t]*```\s*$/;

/** Where the first tool call or its wrapper opens, or -1. */
export const firstCallIndex = (
  text: string,
  knownToolNames: string[],
): number => {
  const names = ["toolbridge_calls", ...knownToolNames]
    .map(escapeRegExp)
    .join("|");
  return text.search(
    new RegExp(`<\\s*(?:[\\w.-]+:)?(?:${names})(?![\\w.-])`, "i"),
  );
};

const unwrapFence = (text: string): string => {
  const body = WHOLE_FENCE.exec(text)?.[1];
  return body === undefined || body.includes("```") ? text : body;
};

/** Unwraps the arguments, or any one of them, when a single fence holds it all. */
export const unwrapFencedArguments = (xml: string): string => {
  if (!xml.includes("```")) {
    return xml;
  }
  const text = unwrapFence(xml);
  const findElement = elementFinder(text);
  let out = "";
  let end = 0;
  for (let field = findElement(0); field; field = findElement(end)) {
    const { raw, innerStart } = field;
    out += text.slice(end, innerStart) + unwrapFence(raw);
    end = field.end;
    out += text.slice(innerStart + raw.length, end);
  }
  return out + text.slice(end);
};
