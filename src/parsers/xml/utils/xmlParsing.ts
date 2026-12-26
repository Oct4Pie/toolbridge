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
  tools: ReadonlyMap<string, unknown>,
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

interface TagEnd {
  end: number;
  /** Whether the text ends before the tag does. */
  isOpen: boolean;
}

/**
 * Where a tag ends whose name stops at `start`. Nothing if this isn't a tag,
 * such as the `<n` in `i<n;i++`.
 */
const tagEnd = (text: string, start: number): TagEnd | null => {
  if (start < text.length && !/[\s/>]/.test(text.charAt(start))) {
    return null;
  }
  let quote = "";
  let previous = "";
  for (let i = start; i < text.length; i++) {
    const char = text.charAt(i);
    if (char === "<") {
      return null;
    }
    if (quote) {
      quote = char === quote ? "" : quote;
    } else if (char === ">") {
      return { end: i + 1, isOpen: false };
    } else if (previous === "=" && (char === '"' || char === "'")) {
      quote = char;
    }
    previous = char.trim() || previous;
  }
  return { end: text.length, isOpen: true };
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

export interface StartTag extends TagEnd {
  name: string;
  local: string;
  start: number;
  selfClosing: boolean;
}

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
  const tag = tagEnd(text, endPointer);
  return (
    tag && {
      ...tag,
      name,
      local: getLocalName(name),
      start: index,
      selfClosing: text.slice(index, tag.end).endsWith("/>"),
    }
  );
};

export const parseEndTag = (
  text: string,
  index: number,
): (TagEnd & { name: string }) | null => {
  const parsed = parseTagName(text, index + 2);
  if (!parsed) {
    return null;
  }
  const { name, endPointer } = parsed;
  const tag = tagEnd(text, endPointer);
  return tag && { ...tag, name };
};
