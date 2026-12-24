export const isNameChar = (ch: string): boolean => /[A-Za-z0-9_.:-]/.test(ch);

export const getLocalName = (qName: string): string => {
  const idx = qName.lastIndexOf(":");
  return idx >= 0 ? qName.slice(idx + 1) : qName;
};

/** Whether a tag has this name, with or without a namespace before it. */
export const isNamed = (tagName: string, name: string): boolean => {
  const tag = tagName.toLowerCase();
  const wanted = name.toLowerCase();
  return tag === wanted || tag.endsWith(`:${wanted}`);
};

/** The tool a tag calls. A `:` can be part of its name, or end a namespace. */
export const toolNameIn = (
  tagName: string,
  tools: ReadonlySet<string>,
): string | undefined => {
  let name = tagName.toLowerCase();
  while (!tools.has(name)) {
    const colon = name.indexOf(":");
    if (colon < 0) {
      return undefined;
    }
    name = name.slice(colon + 1);
  }
  return name;
};

export const readUntil = (
  text: string,
  start: number,
  terminator: string,
): number => {
  const end = text.indexOf(terminator, start);
  return end >= 0 ? end + terminator.length : text.length;
};

/**
 * Where a tag ends whose name stops at `start`, or -1 if this isn't a tag, such
 * as the `<n` in `i<n;i++`. A tag that isn't all there yet ends with the text.
 */
const tagEnd = (text: string, start: number): number => {
  if (start < text.length && !/[\s/>]/.test(text.charAt(start))) {
    return -1;
  }
  let quote = "";
  let previous = "";
  for (let i = start; i < text.length; i++) {
    const char = text.charAt(i);
    if (char === "<") {
      return -1;
    }
    if (quote) {
      quote = char === quote ? "" : quote;
    } else if (char === ">") {
      return i + 1;
    } else if (previous === "=" && (char === '"' || char === "'")) {
      quote = char;
    }
    previous = char.trim() || previous;
  }
  return text.length;
};

const parseTagName = (
  text: string,
  startPointer: number,
): { name: string; endPointer: number } | null => {
  let pointer = startPointer;
  let name = "";
  while (pointer < text.length) {
    const char = text[pointer];
    if (!char || !isNameChar(char)) {
      break;
    }
    name += char;
    pointer++;
  }
  if (!name) {
    return null;
  }
  return { name, endPointer: pointer };
};

export type StartTag = {
  name: string;
  local: string;
  start: number;
  end: number;
  selfClosing: boolean;
};

export const parseStartTag = (text: string, index: number): StartTag | null => {
  const pointer = index + 1;
  if (pointer >= text.length) {
    return null;
  }

  const next = text[pointer];
  if (next === "/" || next === "!" || next === "?") {
    return null;
  }

  const parsed = parseTagName(text, pointer);
  if (!parsed) {
    return null;
  }
  const { name, endPointer } = parsed;
  const end = tagEnd(text, endPointer);
  if (end < 0) {
    return null;
  }
  return {
    name,
    local: getLocalName(name),
    start: index,
    end,
    selfClosing: text.slice(index, end).endsWith("/>"),
  };
};

export const parseEndTag = (
  text: string,
  index: number,
): { name: string; local: string; end: number } | null => {
  const parsed = parseTagName(text, index + 2);
  if (!parsed) {
    return null;
  }
  const { name, endPointer } = parsed;
  const end = tagEnd(text, endPointer);
  return end < 0 ? null : { name, local: getLocalName(name), end };
};
