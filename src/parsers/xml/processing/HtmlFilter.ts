const COMMON_HTML_TAGS = [
  "div",
  "span",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "style",
  "script",
  "link",
  "meta",
  "title",
  "head",
  "body",
  "html",
  "form",
  "input",
  "button",
  "textarea",
  "select",
  "option",
];

export const htmlStartRegex = new RegExp(
  `^\\s*<(${COMMON_HTML_TAGS.join("|")})\\b`,
  "i",
);

export const startsWithHtmlTag = (text: string): boolean => {
  return htmlStartRegex.test(text);
};

export const getHtmlTagName = (text: string): string | null => {
  const match = text.match(htmlStartRegex);
  return match?.[1] ?? null;
};
