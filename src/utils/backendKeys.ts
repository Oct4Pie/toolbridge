import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { parse } from "dotenv";

import {
  BACKEND_MODE,
  OLLAMA_API_KEY,
  OLLAMA_BACKEND_URL,
  OPENAI_BACKEND_API_KEY,
  OPENAI_BACKEND_URL,
  bareApiKey,
  isUnsetApiKey,
} from "../config.js";

import type { RequestFormat } from "../types/index.js";

/**
 * Backend API keys that follow `.env` while the proxy runs.
 *
 * `dotenv/config` reads `.env` once at startup, so a key replaced in the file
 * (a short-lived token, a rotated key) stayed invisible until restart and every
 * request got a 401. These getters re-read the file when its mtime or size
 * changes: one stat() per call, no watcher.
 *
 * dotenv never overrides a variable set in the real environment, and neither do
 * these: a key that came from the environment keeps its startup value. When the
 * file is missing, unreadable or has no usable key, the startup value is used,
 * so a blank or half-written file can't drop a working key.
 */

const OPENAI_KEY_NAMES = [
  "BACKEND_LLM_API_KEY",
  "OPENAI_API_KEY",
  "OpenAI Backend_API_KEY",
];
const OLLAMA_KEY_NAMES = ["OLLAMA_API_KEY"];

type EnvValues = Record<string, string>;

export interface EnvKeySource {
  read(names: readonly string[], startupValue: string): string;
}

/** Reads the env file, parsing it again only when its mtime or size changed. */
function createEnvFileReader(
  envFilePath: () => string,
): () => EnvValues | null {
  let cached: {
    path: string;
    mtimeMs: number;
    size: number;
    values: EnvValues;
  } | null = null;

  return () => {
    const path = envFilePath();
    try {
      const stats = statSync(path);
      if (
        cached?.path === path &&
        cached.mtimeMs === stats.mtimeMs &&
        cached.size === stats.size
      ) {
        return cached.values;
      }
      const values = parse(readFileSync(path));
      cached = { path, mtimeMs: stats.mtimeMs, size: stats.size, values };
      return values;
    } catch {
      cached = null;
      return null;
    }
  };
}

export function createEnvKeySource(
  envFilePath: () => string,
  startupEnv: Readonly<Record<string, string | undefined>>,
): EnvKeySource {
  const readFile = createEnvFileReader(envFilePath);
  const atStartup = readFile() ?? {};
  // Set in the environment rather than loaded from .env by dotenv.
  const fromEnvironment = (name: string): boolean => {
    const value = startupEnv[name];
    return value !== undefined && value !== "" && atStartup[name] !== value;
  };

  return {
    read(names, startupValue) {
      const file = readFile();
      if (!file) {
        return startupValue;
      }
      for (const name of names) {
        const value = fromEnvironment(name)
          ? startupEnv[name]
          : file[name]?.trim();
        if (!isUnsetApiKey(value)) {
          return value as string;
        }
      }
      return startupValue;
    },
  };
}

const startupEnv: Record<string, string | undefined> = {};
for (const name of [...OPENAI_KEY_NAMES, ...OLLAMA_KEY_NAMES]) {
  startupEnv[name] = process.env[name];
}

// The file dotenv/config loaded at startup.
const envKeys = createEnvKeySource(() => {
  const configured = process.env["DOTENV_CONFIG_PATH"];
  // An empty DOTENV_CONFIG_PATH means "not set", as it does for dotenv.
  if (configured) {
    return configured.startsWith("~")
      ? join(homedir(), configured.slice(1))
      : configured;
  }
  return resolve(process.cwd(), ".env");
}, startupEnv);

/** The key without a `Bearer` in front, or "" when it is blank or the placeholder. */
function usable(key: string): string {
  return isUnsetApiKey(key) ? "" : bareApiKey(key);
}

export function currentOpenAIBackendApiKey(): string {
  return usable(envKeys.read(OPENAI_KEY_NAMES, OPENAI_BACKEND_API_KEY));
}

export function currentOllamaApiKey(): string {
  return usable(envKeys.read(OLLAMA_KEY_NAMES, OLLAMA_API_KEY));
}

/**
 * The key of the server that gets requests in this format. BACKEND_LLM_BASE_URL
 * sets the server for both formats, and BACKEND_MODE says whose key it takes.
 */
export function currentApiKeyFor(format: RequestFormat): string {
  const server =
    OPENAI_BACKEND_URL === OLLAMA_BACKEND_URL ? BACKEND_MODE : format;
  return server === "ollama"
    ? currentOllamaApiKey()
    : currentOpenAIBackendApiKey();
}

export function currentBackendApiKey(): string {
  return currentApiKeyFor(BACKEND_MODE);
}
