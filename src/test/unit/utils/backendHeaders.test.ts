import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { expect } from "chai";
import { describe, it } from "mocha";

import { OPENAI_BACKEND_API_KEY } from "../../../config.js";
import { buildBackendHeaders } from "../../../utils/http/index.js";

describe("buildBackendHeaders key selection", () => {
  it("sends the OpenAI key to an OpenAI target", () => {
    const headers = buildBackendHeaders(
      undefined,
      {},
      "chat",
      "openai",
      "openai",
    );
    if (OPENAI_BACKEND_API_KEY) {
      expect(headers.Authorization).to.equal(
        `Bearer ${OPENAI_BACKEND_API_KEY}`,
      );
    }
  });
});

const headerUtilsModule = pathToFileURL(
  join(fileURLToPath(import.meta.url), "../../../../utils/http/headerUtils.js"),
).href;
const KEY_VARS = [
  "BACKEND_LLM_API_KEY",
  "OPENAI_API_KEY",
  "OpenAI Backend_API_KEY",
  "OLLAMA_API_KEY",
];

/** The Authorization header sent to Ollama for chat, after checking that the
 * model routes send the same one. */
function ollamaAuthorization(
  clientAuthHeader: string | undefined,
  ollamaApiKey?: string,
  openaiApiKey?: string,
): string | null {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !KEY_VARS.includes(name)),
  ) as NodeJS.ProcessEnv;
  env["DOTENV_CONFIG_PATH"] = "/dev/null";
  env["BACKEND_LLM_BASE_URL"] = "http://127.0.0.1:1";
  env["BACKEND_MODE"] = "ollama";
  if (ollamaApiKey) {
    env["OLLAMA_API_KEY"] = ollamaApiKey;
  }
  if (openaiApiKey) {
    env["BACKEND_LLM_API_KEY"] = openaiApiKey;
  }
  const script = `
    const { buildBackendHeaders, resolveOllamaAuthHeader } = await import(${JSON.stringify(headerUtilsModule)});
    const client = ${JSON.stringify(clientAuthHeader ?? null)} ?? undefined;
    const chat = buildBackendHeaders(client, {}, "chat", "ollama", "ollama").Authorization;
    if (resolveOllamaAuthHeader(client) !== chat) throw new Error("model routes send another key");
    console.log(JSON.stringify(chat ?? null));
  `;
  return JSON.parse(
    execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: tmpdir(),
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim(),
  ) as string | null;
}

describe("buildBackendHeaders client Authorization for Ollama targets", () => {
  it("sends the Ollama key, not the OpenAI key, to an Ollama target", () => {
    expect(ollamaAuthorization(undefined, "server-key", "other-key")).to.equal(
      "Bearer server-key",
    );
    expect(ollamaAuthorization(undefined, undefined, "other-key")).to.equal(
      null,
    );
  });

  it("forwards the client's header when no OLLAMA_API_KEY is set", () => {
    expect(ollamaAuthorization("Bearer client-key")).to.equal(
      "Bearer client-key",
    );
  });

  it("prefers OLLAMA_API_KEY over the client's header", () => {
    expect(ollamaAuthorization("Bearer client-key", "server-key")).to.equal(
      "Bearer server-key",
    );
  });

  it("sends no Authorization when neither is set", () => {
    expect(ollamaAuthorization(undefined)).to.equal(null);
  });
});
