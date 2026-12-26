import {
  isRecord,
  type UnknownRecord,
} from "./translation/utils/typeGuards.js";

/** Not settings of ToolBridge: what the file is, and what its tests read. */
const OTHER_KEYS = ["version", "name", "description", "testing"];

/** "_comments", "$schema" and "//" are common names for notes in JSON. */
export const isNote = (key: string): boolean => /^(?:_|\$|\/\/)/.test(key);

const simplify = (key: string): string =>
  key.toLowerCase().replaceAll(/[_-]/g, "");

function pathsIn(settings: UnknownRecord, prefix = ""): string[] {
  return Object.entries(settings).flatMap(([key, value]) => {
    const path = `${prefix}${key}`;
    return isRecord(value) ? [path, ...pathsIn(value, `${path}.`)] : [path];
  });
}

function find(
  file: UnknownRecord,
  known: UnknownRecord,
  prefix = "",
): string[] {
  return Object.entries(file).flatMap(([key, value]) => {
    if (isNote(key)) {
      return [];
    }
    if (!Object.hasOwn(known, key)) {
      return [`${prefix}${key}`];
    }
    const setting = known[key];
    return isRecord(setting) && isRecord(value)
      ? find(value, setting, `${prefix}${key}.`)
      : [];
  });
}

/**
 * The settings in a config file that aren't known, each with a known one of the
 * same name if it only differs in its case or place.
 */
function unknownSettings(file: UnknownRecord, known: UnknownRecord): string[] {
  const ours = (settings: UnknownRecord): UnknownRecord =>
    Object.fromEntries(
      Object.entries(settings).filter(([key]) => !OTHER_KEYS.includes(key)),
    );
  const knownPaths = pathsIn(ours(known));
  return find(ours(file), known).map((path) => {
    const parts = path.split(".");
    const name = simplify(parts.at(-1) ?? "");
    const section = `${parts.slice(0, -1).join(".")}.`;
    const similar = knownPaths.filter(
      (other) => simplify(other.split(".").at(-1) ?? "") === name,
    );
    const meant =
      similar.find((other) => other.startsWith(section)) ?? similar[0];
    return meant ? `"${path}" (did you mean "${meant}"?)` : `"${path}"`;
  });
}

/** The known settings of a section in which people choose the names. */
export function perName(section: unknown, known: UnknownRecord): UnknownRecord {
  const names = isRecord(section) ? Object.keys(section) : [];
  return Object.fromEntries(names.map((name) => [name, known]));
}

/** Settings with a typo keep their default, so the log says which these are. */
export function warnUnknownSettings(
  path: string,
  file: unknown,
  known: UnknownRecord,
): void {
  const unknown = isRecord(file) ? unknownSettings(file, known) : [];
  if (unknown.length > 0) {
    console.warn(
      `[CONFIG] ToolBridge doesn't know these settings in ${path}, so they have no effect: ${unknown.join(", ")}`,
    );
  }
}
