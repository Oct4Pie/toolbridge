const CONTROLS: Record<string, string> = {
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

/** Models often write line breaks in a JSON string as they are. */
const escapeControls = (json: string): string => {
  let inString = false;
  return json.replace(/\\[\s\S]|["\n\r\t]/g, (match) => {
    if (match === '"') {
      inString = !inString;
    }
    return inString ? (CONTROLS[match] ?? match) : match;
  });
};

export const parseJson = (json: string): unknown => {
  for (const text of [json, escapeControls(json)]) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // Not valid this way.
    }
  }
  return undefined;
};

/** Where the string that starts at `from` ends, or the end of the text. */
const stringEnd = (text: string, from: number): number => {
  let i = from + 1;
  while (i < text.length && text[i] !== '"') {
    i += text[i] === "\\" ? 2 : 1;
  }
  return i;
};

/** The object or array that starts at `from`, with its end at `end`. */
interface JsonText {
  end: number;
  /** The brackets that a model left out before the closing tag. */
  missing: string;
}

const CLOSING: Record<string, string> = { "{": "}", "[": "]" };

export const jsonAt = (
  text: string,
  from: number,
  close?: string,
  isWhole?: boolean,
): JsonText | undefined => {
  let missing = "";
  let i = from;
  for (; i < text.length; i++) {
    const char = text.charAt(i);
    if (char === '"') {
      i = stringEnd(text, i);
    } else if (CLOSING[char]) {
      missing = CLOSING[char] + missing;
    } else if (/[}\]]/.test(char)) {
      missing = missing.slice(1);
      if (missing === "") {
        return { end: i + 1, missing };
      }
    } else if (close && text.startsWith(close, i)) {
      return { end: i, missing };
    }
  }
  // Past the end, a string has no closing quote.
  return isWhole && i === text.length ? { end: i, missing } : undefined;
};

/** Reads a text piece by piece, and notes when it ended too early. */
export class TextReader {
  /** Whether more text could turn what is here into a call. */
  ranOut = false;
  /** If it could, one of these has to arrive first. */
  waitFor: string[] | undefined;

  constructor(
    readonly text: string,
    public pos: number,
    /** Whether this is all the text there will be. */
    readonly final: boolean,
    /** Whether a closing tag follows the text. */
    private readonly isWhole = false,
  ) {}

  at(literal: string): boolean {
    if (this.text.startsWith(literal, this.pos)) {
      return true;
    }
    this.ranOut ||=
      this.text.length - this.pos < literal.length &&
      literal.startsWith(this.text.slice(this.pos));
    return false;
  }

  take(literal: string): boolean {
    const found = this.at(literal);
    this.pos += found ? literal.length : 0;
    return found;
  }

  /** Moves past what a sticky pattern matches here. */
  skip(pattern: RegExp): void {
    pattern.lastIndex = this.pos;
    this.pos += pattern.exec(this.text)?.[0].length ?? 0;
  }

  space(): void {
    this.skip(/\s*/y);
  }

  /** Moves past a closing tag. */
  end(close: string): boolean {
    this.space();
    return this.take(close);
  }

  /** Whether this is the end of the text so far, but not of the reply. */
  hasMore(): boolean {
    return !this.final && this.pos >= this.text.length;
  }

  /** The tool that is named here, if there is one. */
  toolName(tools: string[]): string | undefined {
    const longest = Math.max(...tools.map((tool) => tool.length));
    const rest = this.text
      .slice(this.pos, this.pos + longest + 1)
      .toLowerCase();
    let found: string | undefined;
    for (const tool of tools) {
      const name = tool.toLowerCase();
      if (rest.startsWith(name)) {
        const isWhole = !/[\w.-]/.test(rest.charAt(name.length));
        found = isWhole && name.length > (found?.length ?? 0) ? tool : found;
      } else {
        this.ranOut ||= name.startsWith(rest);
      }
    }
    this.pos += found?.length ?? 0;
    return found;
  }

  /**
   * The text up to a closing tag. The tag may also be part of that text, so it
   * only counts if one of `next` follows it.
   */
  until(close: string, next: string[] = [""]): string | undefined {
    const start = this.pos;
    let end = this.text.indexOf(close, start);
    for (; end >= 0; end = this.text.indexOf(close, end + 1)) {
      this.pos = end + close.length;
      this.space();
      if (next.some((tag) => this.at(tag))) {
        return this.text.slice(start, end);
      }
    }
    this.ranOut = true;
    return undefined;
  }

  /** The object or array here. More can't help before `close` arrives. */
  json(close?: string, parse = parseJson): unknown {
    const found = jsonAt(this.text, this.pos, close, this.isWhole);
    if (!found) {
      this.ranOut = true;
      this.waitFor = close === undefined ? [] : [close];
      return undefined;
    }
    const { end, missing } = found;
    const value = parse(this.text.slice(this.pos, end) + missing);
    this.pos = end;
    return value;
  }
}
