import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";

import { createEnvKeySource } from "../../../utils/backendKeys.js";

const NAMES = ["BACKEND_LLM_API_KEY", "OPENAI_API_KEY"];
const KEY_VARS = [...NAMES, "OpenAI Backend_API_KEY", "OLLAMA_API_KEY"];

const headerUtilsModule = pathToFileURL(
  join(fileURLToPath(import.meta.url), "../../../../utils/http/headerUtils.js"),
).href;

describe("createEnvKeySource", () => {
  let dir: string;
  let envFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "toolbridge-keys-"));
    envFile = join(dir, ".env");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("uses a key written to .env after startup, with no restart", () => {
    writeFileSync(envFile, "BACKEND_LLM_API_KEY=first\n");
    const keys = createEnvKeySource(() => envFile, {
      BACKEND_LLM_API_KEY: "first",
    });
    expect(keys.read(NAMES, "first")).to.equal("first");

    writeFileSync(envFile, "BACKEND_LLM_API_KEY=second-key\n");
    expect(keys.read(NAMES, "first")).to.equal("second-key");
  });

  it("keeps a key set in the environment, as dotenv does", () => {
    writeFileSync(envFile, "BACKEND_LLM_API_KEY=from-file\n");
    const keys = createEnvKeySource(() => envFile, {
      BACKEND_LLM_API_KEY: "from-shell",
    });
    writeFileSync(envFile, "BACKEND_LLM_API_KEY=rotated-in-file\n");
    expect(keys.read(NAMES, "from-shell")).to.equal("from-shell");
  });

  it("falls back to the startup key when .env is missing", () => {
    const keys = createEnvKeySource(() => envFile, {});
    expect(keys.read(NAMES, "startup")).to.equal("startup");
  });

  it("falls back to the startup key when the line is blank or gone", () => {
    writeFileSync(envFile, "BACKEND_LLM_API_KEY=first\n");
    const keys = createEnvKeySource(() => envFile, {
      BACKEND_LLM_API_KEY: "first",
    });
    writeFileSync(envFile, "BACKEND_LLM_API_KEY=   \n");
    expect(keys.read(NAMES, "first")).to.equal("first");
    writeFileSync(envFile, "# no key here\n");
    expect(keys.read(NAMES, "first")).to.equal("first");
  });

  it("follows the same fallback order as startup", () => {
    writeFileSync(envFile, "OPENAI_API_KEY=openai\n");
    const keys = createEnvKeySource(() => envFile, {
      OPENAI_API_KEY: "openai",
    });
    expect(keys.read(NAMES, "openai")).to.equal("openai");

    writeFileSync(
      envFile,
      "OPENAI_API_KEY=openai\nBACKEND_LLM_API_KEY=backend\n",
    );
    expect(keys.read(NAMES, "openai")).to.equal("backend");
  });
});

describe("backend key rotation", () => {
  it("sends the key now in .env, not the one read at startup", () => {
    const dir = mkdtempSync(join(tmpdir(), "toolbridge-rotate-"));
    try {
      const envFile = join(dir, ".env");
      writeFileSync(envFile, "BACKEND_LLM_API_KEY=first\n");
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
        Object.entries(process.env).filter(
          ([name]) => !KEY_VARS.includes(name),
        ),
      ) as NodeJS.ProcessEnv;
      env["DOTENV_CONFIG_PATH"] = envFile;
      const script = `
        import { writeFileSync } from "node:fs";
        const { buildBackendHeaders } = await import(${JSON.stringify(headerUtilsModule)});
        const before = buildBackendHeaders(undefined, {}, "chat", "openai", "openai").Authorization;
        writeFileSync(${JSON.stringify(envFile)}, "BACKEND_LLM_API_KEY=second-key\\n");
        const after = buildBackendHeaders(undefined, {}, "chat", "openai", "openai").Authorization;
        console.log(JSON.stringify([before, after]));
      `;
      const output = execFileSync(
        process.execPath,
        ["--input-type=module", "-e", script],
        {
          cwd: dir,
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      expect(JSON.parse(output.trim())).to.deep.equal([
        "Bearer first",
        "Bearer second-key",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
