import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { expect } from "chai";
import { describe, it } from "mocha";

import { bareApiKey, isUnsetApiKey } from "../../../config.js";
import { createEnvKeySource } from "../../../utils/backendKeys.js";

const here = fileURLToPath(import.meta.url);
const configModule = pathToFileURL(join(here, "../../../../config.js")).href;
const headerUtilsModule = pathToFileURL(
  join(here, "../../../../utils/http/headerUtils.js"),
).href;
const exampleKey =
  /^BACKEND_LLM_API_KEY=(.*)$/m.exec(
    readFileSync(join(here, "../../../../../../.env.example"), "utf8"),
  )?.[1] ?? "";
const KEY_VARS = [
  "BACKEND_LLM_API_KEY",
  "OPENAI_API_KEY",
  "OpenAI Backend_API_KEY",
  "OLLAMA_API_KEY",
];

/** Runs a script with BACKEND_LLM_API_KEY set and prints its JSON result. */
function runWithKey(key: string, script: string): unknown {
  const dir = mkdtempSync(join(tmpdir(), "toolbridge-placeholder-"));
  try {
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        backends: {
          defaultMode: "openai",
          defaultBaseUrls: { openai: "http://127.0.0.1:1/v1" },
        },
      }),
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !KEY_VARS.includes(name)),
    ) as NodeJS.ProcessEnv;
    env["DOTENV_CONFIG_PATH"] = "/dev/null";
    env["BACKEND_LLM_BASE_URL"] = "";
    env["BACKEND_LLM_API_KEY"] = key;
    const output = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return JSON.parse(output.trim()) as unknown;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("isUnsetApiKey", () => {
  it("treats blank values and the placeholder in any case as not set", () => {
    for (const value of [
      undefined,
      "",
      "   ",
      "YOUR_API_KEY_HERE",
      "your_api_key_here",
      " Your_Api_Key_Here ",
      "Bearer",
      "Bearer your_api_key_here",
    ]) {
      expect(isUnsetApiKey(value), String(value)).to.equal(true);
    }
  });

  it("accepts a real key", () => {
    expect(isUnsetApiKey("sk-real")).to.equal(false);
  });

  it("covers the key in .env.example", () => {
    expect(exampleKey).to.not.equal("");
    expect(isUnsetApiKey(exampleKey)).to.equal(true);
  });
});

describe("key saved with Bearer in front", () => {
  it("is read as the key alone", () => {
    for (const value of [
      "sk-real",
      " sk-real ",
      "Bearer sk-real",
      "bearer  sk-real",
    ]) {
      expect(bareApiKey(value), value).to.equal("sk-real");
    }
    expect(bareApiKey("Bearer-like-key")).to.equal("Bearer-like-key");
  });

  it("is sent with one Bearer", () => {
    const authorization = runWithKey(
      "Bearer sk-real",
      `
        const { buildBackendHeaders } = await import(${JSON.stringify(headerUtilsModule)});
        const headers = buildBackendHeaders(undefined, {}, "chat", "openai", "openai");
        console.log(JSON.stringify(headers.Authorization ?? null));
      `,
    );
    expect(authorization).to.equal("Bearer sk-real");
  });
});

describe("placeholder backend key", () => {
  it("keeps the startup key when .env is reset to the placeholder", () => {
    const dir = mkdtempSync(join(tmpdir(), "toolbridge-placeholder-"));
    try {
      const envFile = join(dir, ".env");
      writeFileSync(envFile, "BACKEND_LLM_API_KEY=first\n");
      const keys = createEnvKeySource(() => envFile, {
        BACKEND_LLM_API_KEY: "first",
      });
      writeFileSync(envFile, `BACKEND_LLM_API_KEY=${exampleKey}\n`);
      expect(keys.read(["BACKEND_LLM_API_KEY"], "first")).to.equal("first");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sends the client's key instead of the placeholder", () => {
    const authorization = runWithKey(
      exampleKey,
      `
        const { buildBackendHeaders } = await import(${JSON.stringify(headerUtilsModule)});
        const headers = buildBackendHeaders("Bearer client-key", {}, "chat", "openai", "openai");
        console.log(JSON.stringify(headers.Authorization ?? null));
      `,
    );
    expect(authorization).to.equal("Bearer client-key");
  });

  it("refuses to start with the placeholder from .env.example", () => {
    const result = runWithKey(
      exampleKey,
      `
        const { validateConfig } = await import(${JSON.stringify(configModule)});
        try { validateConfig(); console.log(JSON.stringify("started")); }
        catch (error) { console.log(JSON.stringify(error.message)); }
      `,
    );
    expect(result).to.match(/BACKEND_LLM_API_KEY is required/);
  });
});
