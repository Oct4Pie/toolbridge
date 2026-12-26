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

export const isGenericMessageRole = (
  value: unknown,
): value is GenericMessageRole =>
  typeof value === "string" &&
  GENERIC_MESSAGE_ROLES.has(value as GenericMessageRole);
