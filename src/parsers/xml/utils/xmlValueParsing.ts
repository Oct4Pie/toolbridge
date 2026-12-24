import { elementFinder } from "./elements.js";
import { decodeCdataAndEntities } from "./xmlCleaning.js";

export const parseValue = (value: string): string | number | boolean => {
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === "true") {
    return true;
  }
  if (trimmed.toLowerCase() === "false") {
    return false;
  }
  if (!Number.isNaN(Number(trimmed)) && trimmed !== "") {
    return Number(trimmed);
  }
  return decodeCdataAndEntities(value);
};

export const extractNestedObject = (xml: string): Record<string, unknown> => {
  const obj: Record<string, unknown> = {};
  const findElement = elementFinder(xml);

  for (let match = findElement(0); match; match = findElement(match.end)) {
    const { name: key, raw } = match;
    const value =
      raw.includes("<") && raw.includes(">")
        ? extractNestedObject(raw)
        : parseValue(raw);

    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const existing = obj[key];
      if (Array.isArray(existing)) {
        existing.push(value);
      } else {
        obj[key] = [existing, value];
      }
    } else {
      obj[key] = value;
    }
  }

  return obj;
};
