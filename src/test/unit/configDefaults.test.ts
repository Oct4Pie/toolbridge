import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { expect } from "chai";
import { describe, it } from "mocha";

const configModule = pathToFileURL(
  join(fileURLToPath(import.meta.url), "../../../config.js"),
).href;

function passToolsWithoutConfigFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "toolbridge-config-"));
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DOTENV_CONFIG_PATH: "/dev/null",
    };
    delete env["TOOLBRIDGE_PASS_TOOLS"];
    return execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const c = await import(${JSON.stringify(configModule)}); console.log(c.PASS_TOOLS);`,
      ],
      { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("config defaults", () => {
  it("uses XML tools when config.json has no passTools (issue #1)", () => {
    expect(passToolsWithoutConfigFile()).to.equal("false");
  });
});

describe("the config.json in the repository", () => {
  // The tests read "testing" themselves.
  const about = ["version", "name", "description", "_comments", "testing"];

  function unknownSettings(file: object, known: object, path = ""): string[] {
    return Object.entries(file).flatMap(([key, value]) => {
      const name = `${path}${key}`;
      if (about.includes(name)) {
        return [];
      }
      if (!(key in known)) {
        return [name];
      }
      const inner = (known as Record<string, unknown>)[key];
      return typeof inner === "object" && inner !== null
        ? unknownSettings(value, inner, `${name}.`)
        : [];
    });
  }

  it("has no settings that ToolBridge doesn't know", async () => {
    const root = join(fileURLToPath(import.meta.url), "../../../../..");
    const file = JSON.parse(readFileSync(join(root, "config.json"), "utf8"));
    const { config } = await import("../../config.js");
    expect(unknownSettings(file, config)).to.deep.equal([]);
  });
});

function backendUrlWithConfigFile(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), "toolbridge-config-"));
  try {
    writeFileSync(join(dir, "config.json"), contents);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DOTENV_CONFIG_PATH: "/dev/null",
      BACKEND_LLM_BASE_URL: "",
    };
    return execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const c = await import(${JSON.stringify(configModule)}); console.log(c.OPENAI_BACKEND_URL);`,
      ],
      { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("config.json encoding", () => {
  const json = JSON.stringify({
    backends: { defaultBaseUrls: { openai: "http://127.0.0.1:1/v1" } },
  });

  it("reads a config.json saved with a UTF-8 byte order mark", () => {
    expect(backendUrlWithConfigFile(`\uFEFF${json}`)).to.equal(
      "http://127.0.0.1:1/v1",
    );
  });

  it("still rejects a config.json that is not valid JSON", () => {
    expect(() => backendUrlWithConfigFile(`\uFEFF{ not json`)).to.throw(
      /Invalid JSON/,
    );
  });
});
