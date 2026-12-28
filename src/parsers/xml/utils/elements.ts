export interface ElementMatch {
  name: string;
  raw: string;
  /** Where the text between the tags starts. */
  innerStart: number;
  end: number;
}

/**
 * Finds elements such as `<path>a.txt</path>`, up to the first closing tag of
 * that name. A field without one goes up to the next field. Looking up the
 * closing tags once keeps this fast in text full of tags that are never closed.
 */
export const elementFinder = (
  text: string,
  isField: (name: string) => boolean = () => false,
): ((from: number) => ElementMatch | null) => {
  const lastClosing = new Map<string, number>();
  for (const match of text.matchAll(/<\/([a-zA-Z0-9_.-]+)>/g)) {
    lastClosing.set(match[1] ?? "", match.index ?? 0);
  }
  const opening = /<([a-zA-Z0-9_.-]+)[^>]*>/g;

  return (from) => {
    opening.lastIndex = from;
    for (let match = opening.exec(text); match; match = opening.exec(text)) {
      const innerStart = opening.lastIndex;
      let name = match[1] ?? "";
      // Models also write `<paths>a.txt</path>`.
      while (name && (lastClosing.get(name) ?? -1) < innerStart) {
        name = name.slice(0, -1);
      }
      if (name) {
        const close = text.indexOf(`</${name}>`, innerStart);
        return {
          name,
          raw: text.slice(innerStart, close),
          innerStart,
          end: close + name.length + 3,
        };
      }
      const [tag, field = ""] = match;
      if (isField(field) && !tag.endsWith("/>")) {
        const next = [...text.slice(innerStart).matchAll(opening)].find(
          ([, other = ""]) => other !== field && isField(other),
        );
        const end = next ? innerStart + next.index : text.length;
        const raw = text.slice(innerStart, end);
        return { name: field, raw, innerStart, end };
      }
      opening.lastIndex = match.index + 1;
    }
    return null;
  };
};
