/** The character of an entity such as `&#39;` or `&#x27;`, if there is one. */
const numericEntity = (entity: string): string => {
  const digits = entity.slice(2, -1);
  const code = Number(/^x/i.test(digits) ? `0${digits}` : digits);
  const isCharacter =
    code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
  return isCharacter ? String.fromCodePoint(code) : entity;
};

export const decodeHtmlEntities = (text: string): string => {
  const entities: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&apos;": "'",
    "&nbsp;": " ",
  };
  return text.replace(
    /&(?:amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#[xX][\dA-Fa-f]{1,6});/g,
    (match) => entities[match] ?? numericEntity(match),
  );
};

export const decodeCdataAndEntities = (text: string): string => {
  let out = text.replace(/<!\[CDATA\[([\s\S]*?)]]>/g, (_, inner) => inner);
  out = decodeHtmlEntities(out);
  return out;
};

export const preprocessForParsing = (text: string): string | null => {
  let processed = text;

  if (processed.includes("<?xml")) {
    processed = processed.replace(/<\?xml[^>]*\?>\s*/i, "");
  }

  const codeBlockRegex = /```(?:xml|markup|)[\s\n]?([\s\S]*?)[\s\n]?```/i;
  const codeBlockMatch = codeBlockRegex.exec(processed);
  if (codeBlockMatch?.[1]) {
    processed = codeBlockMatch[1];
  }

  const xmlCommentRegex = /<!--\s*([\s\S]*?)\s*-->/;
  const xmlCommentMatch = xmlCommentRegex.exec(processed);
  const commentContent = xmlCommentMatch?.[1]?.trim();
  if (
    commentContent &&
    commentContent.startsWith("<") &&
    commentContent.endsWith(">")
  ) {
    processed = commentContent;
  }

  if (
    processed.includes('{"') &&
    processed.includes('"<') &&
    processed.includes('>"}')
  ) {
    const jsonXmlMatch = processed.match(/["']([^"']*<[^"']*>[^"']*)["']/);
    if (jsonXmlMatch?.[1]) {
      processed = jsonXmlMatch[1];
    }
  }

  const firstTagIndex = processed.indexOf("<");
  if (firstTagIndex > 0) {
    processed = processed.substring(firstTagIndex);
  } else if (firstTagIndex === -1) {
    return null;
  }

  processed = processed.trim();
  if (!processed.startsWith("<") || !processed.endsWith(">")) {
    return processed;
  }

  return processed;
};
