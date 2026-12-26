import { withoutLatest } from "../../modelSettings.js";

/** A model in a list for OpenAI clients, which has an id, or for Ollama's. */
interface Listed {
  id?: string;
  name?: string;
  model?: string;
}

export function renamed<T extends Listed>(listed: T, name: string): T {
  const { id, model } = listed;
  return {
    ...listed,
    name,
    ...(id && { id: name }),
    ...(model && { model: name }),
  };
}

/** Adds the names from config.json that stand for a model on the list. */
export function withOtherNames<T extends Listed>(
  list: T[],
  otherNames: [name: string, model: string][],
): T[] {
  const nameOf = ({ id, name }: T): string => withoutLatest(id ?? name ?? "");
  const byName = new Map(list.map((listed) => [nameOf(listed), listed]));
  const added = otherNames.flatMap(([name, model]) => {
    const found = byName.get(withoutLatest(model));
    return found ? [renamed(found, name)] : [];
  });
  const names = new Set(added.map(nameOf));
  return [...list.filter((listed) => !names.has(nameOf(listed))), ...added];
}
