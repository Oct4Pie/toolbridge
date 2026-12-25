import { isRecord } from "./translation/utils/typeGuards.js";
import { isNote } from "./warnUnknownSettings.js";

interface ModelSettings {
  /** The name that the backend knows the model by. */
  model?: string;
  passTools?: boolean;
}

const TYPES = {
  model: ["the name of a model", "string"],
  passTools: ["true or false", "boolean"],
} as const;

/** To Ollama, a name without a tag is the one with ":latest". */
export const withoutLatest = (name: string): string =>
  name.replace(/:latest$/, "");

function mistakesIn(name: string, settings: unknown): string[] {
  const path = `models[${JSON.stringify(name)}]`;
  if (!isRecord(settings)) {
    return [`${path} has to be an object such as {"passTools": true}`];
  }
  return Object.entries(TYPES).flatMap(([key, [what, type]]) => {
    const value = settings[key];
    return value === undefined || (value !== "" && typeof value === type)
      ? []
      : [`${path}.${key} has to be ${what}, not ${JSON.stringify(value)}`];
  });
}

/** What the `models` section of config.json changes for single models. */
export class SettingsPerModel {
  private readonly settings: Map<string, ModelSettings>;

  constructor(section: unknown) {
    if (section !== undefined && !isRecord(section)) {
      throw new Error("models in config.json has to be an object.");
    }
    const entries = Object.entries(section ?? {}).filter(
      ([name]) => !isNote(name),
    );
    const mistakes = entries.flatMap((entry) => mistakesIn(...entry));
    if (mistakes.length > 0) {
      throw new Error(`In config.json, ${mistakes.join("; ")}.`);
    }
    this.settings = new Map(
      entries.map(([name, settings]) => [
        withoutLatest(name),
        settings as ModelSettings,
      ]),
    );
  }

  get(model: unknown): ModelSettings {
    return typeof model === "string"
      ? (this.settings.get(withoutLatest(model)) ?? {})
      : {};
  }

  /** The names that stand for another model of the backend, and that model. */
  get otherNames(): [name: string, model: string][] {
    return [...this.settings].flatMap(([name, { model }]) =>
      model ? [[name, model]] : [],
    );
  }
}
