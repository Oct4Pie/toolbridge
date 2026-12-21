import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
