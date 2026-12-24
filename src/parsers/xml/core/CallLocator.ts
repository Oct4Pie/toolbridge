import { escapeRegExp } from "../utils/escapeRegExp.js";
import { parseStartTag, readUntil, toolNameIn } from "../utils/xmlParsing.js";

import { findBalancedElement } from "./XmlBalancer.js";

const WRAPPER = "toolbridge_calls";
const WRAPPER_CLOSE = `</${WRAPPER}>`;

/** The first call in a reply. Its arguments may contain other calls as text. */
export interface CallLocation {
  kind: "wrapper" | "tool";
  name: string;
  start: number;
  /** For a wrapper, where the text between its tags starts. */
  innerStart: number;
  /** For a wrapper, where that text ends. */
  innerEnd: number;
  end: number;
  /** Whether the call, or each call in the wrapper, has its closing tag. */
  complete: boolean;
}

// A call's tag is followed by its arguments, a mention of it by text.
const ARGUMENTS = new RegExp(`^\\s*(?:\\{|\`\`\`|<(?!/|${WRAPPER}))`, "i");

/** The wrapper's own closing tag when a call in it isn't closed, or -1. */
const lastClosingTag = (text: string, start: number): number => {
  const rest = text.slice(start);
  const opened = rest.split(`<${WRAPPER}>`).length;
  const closed = rest.split(WRAPPER_CLOSE).length;
  return closed < opened ? -1 : text.lastIndexOf(WRAPPER_CLOSE);
};

const locateInWrapper = (
  text: string,
  wrapperStart: number,
  wrapperInner: number,
  tools: ReadonlySet<string>,
): CallLocation => {
  let start = wrapperStart;
  let innerStart = wrapperInner;
  const at = (
    innerEnd: number,
    end: number,
    complete: boolean,
  ): CallLocation => ({
    kind: "wrapper",
    name: WRAPPER,
    start,
    innerStart,
    innerEnd,
    end,
    complete,
  });
  const unclosed = new Set<number>();
  let hasCall = false;
  let pointer = innerStart;
  for (;;) {
    const lt = text.indexOf("<", pointer);
    if (lt < 0) {
      return at(text.length, text.length, false);
    }
    if (text.startsWith(WRAPPER_CLOSE, lt)) {
      return at(lt, lt + WRAPPER_CLOSE.length, true);
    }
    if (text.startsWith("<![CDATA[", lt)) {
      pointer = readUntil(text, lt + 9, "]]>");
      continue;
    }
    const tag = parseStartTag(text, lt);
    if (!tag) {
      pointer = lt + 1;
      continue;
    }
    if (tag.local.toLowerCase() === WRAPPER) {
      // Either the first tag was only mentioned, or its closing tag is missing.
      if (hasCall) {
        return at(lt, lt, true);
      }
      start = lt;
      innerStart = tag.end;
      pointer = tag.end;
      continue;
    }
    const tool = toolNameIn(tag.name, tools);
    const element = findBalancedElement(text, tool ?? tag.local, lt, unclosed);
    if (element) {
      hasCall ||= tool !== undefined;
      pointer = element.end;
    } else if (tool !== undefined || ARGUMENTS.test(text.slice(tag.end))) {
      const close = lastClosingTag(text, start);
      return close < tag.end
        ? at(text.length, text.length, false)
        : at(close, close + WRAPPER_CLOSE.length, false);
    } else {
      pointer = lt + 1;
    }
  }
};

/** Finds the first of these tags that opens a call, or a wrapper with one. */
const locateFirst = (
  text: string,
  tags: string[],
  knownToolNames: string[],
  from: number,
  unclosed = new Set<number>(),
): CallLocation | null => {
  const tools = new Set(knownToolNames.map((name) => name.toLowerCase()));
  const names = tags.map(escapeRegExp).join("|");
  const opening = new RegExp(`<(?:[\\w.-]+:)?(?:${names})(?=[\\s/>])`, "gi");
  opening.lastIndex = from;
  for (let match = opening.exec(text); match; match = opening.exec(text)) {
    const start = match.index;
    const tag = parseStartTag(text, start);
    if (!tag) {
      continue;
    }
    if (tag.local.toLowerCase() === WRAPPER) {
      return locateInWrapper(text, start, tag.end, tools);
    }
    const tool = toolNameIn(tag.name, tools) ?? tag.local;
    const element = findBalancedElement(text, tool, start, unclosed);
    if (element || ARGUMENTS.test(text.slice(tag.end))) {
      const end = element?.end ?? text.length;
      return {
        kind: "tool",
        name:
          knownToolNames.find((name) => name.toLowerCase() === tool) ?? tool,
        start,
        innerStart: start,
        innerEnd: end,
        end,
        complete: element !== null,
      };
    }
  }
  return null;
};

export const locateCall = (
  text: string,
  knownToolNames: string[],
  from = 0,
): CallLocation | null =>
  locateFirst(text, [WRAPPER, ...knownToolNames], knownToolNames, from);

/**
 * The first call from `from` on, whether or not a wrapper is around it. Pass the
 * same `unclosed` when searching a text again, so each tag is looked at once.
 */
export const locateToolElement = (
  text: string,
  knownToolNames: string[],
  from: number,
  unclosed: Set<number>,
): CallLocation | null =>
  knownToolNames.length > 0
    ? locateFirst(text, knownToolNames, knownToolNames, from, unclosed)
    : null;

/** The calls and wrappers in a reply that aren't inside another. */
export const locateAll = (
  text: string,
  knownToolNames: string[],
): CallLocation[] => {
  const calls: CallLocation[] = [];
  let next = locateCall(text, knownToolNames);
  while (next) {
    calls.push(next);
    next = locateCall(text, knownToolNames, next.end);
  }
  return calls;
};

/** The text between the tags of each wrapper that isn't inside a call. */
export const wrapperContents = (
  text: string,
  knownToolNames: string[],
): string[] =>
  locateAll(text, knownToolNames)
    .filter((call) => call.kind === "wrapper" && call.end > call.innerEnd)
    .map((call) => text.slice(call.innerStart, call.innerEnd));

/** The tool calls in a reply, in a wrapper or not, that aren't inside another. */
export const locateToolCalls = (
  text: string,
  knownToolNames: string[],
): CallLocation[] =>
  locateAll(text, knownToolNames).flatMap((call) =>
    call.kind === "tool"
      ? [call]
      : locateAll(text.slice(call.innerStart, call.innerEnd), knownToolNames)
          .filter((inner) => inner.kind === "tool")
          .map((inner) => ({
            ...inner,
            start: inner.start + call.innerStart,
            innerStart: inner.innerStart + call.innerStart,
            innerEnd: inner.innerEnd + call.innerStart,
            end: inner.end + call.innerStart,
          })),
  );
