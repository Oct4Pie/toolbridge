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
