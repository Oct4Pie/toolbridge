import type { GenericMessageRole } from "../types/generic.js";

const GENERIC_MESSAGE_ROLES: ReadonlySet<GenericMessageRole> = new Set([
  "system",
  "user",
  "assistant",
  "tool",
]);

export type UnknownRecord = Record<string, unknown>;

export const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isString = (value: unknown): value is string =>
  typeof value === "string";

export const isNumber = (value: unknown): value is number =>
  typeof value === "number" && !Number.isNaN(value);

export const isBoolean = (value: unknown): value is boolean =>
  typeof value === "boolean";

export const isArray = (value: unknown): value is unknown[] =>
  Array.isArray(value);

export const isNullish = (value: unknown): value is null | undefined =>
  value === null || value === undefined;

export const isGenericMessageRole = (
  value: unknown,
): value is GenericMessageRole =>
  typeof value === "string" &&
  GENERIC_MESSAGE_ROLES.has(value as GenericMessageRole);
