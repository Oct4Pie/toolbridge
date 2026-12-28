import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, it } from "mocha";

const root = join(fileURLToPath(import.meta.url), "../../../../..");
const configModule = pathToFileURL(
  join(fileURLToPath(import.meta.url), "../../../config.js"),
).href;

/** What ToolBridge prints when it reads the config.json in a folder. */
function warningsIn(cwd: string): string {
  const { status, stderr } = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `await import("${configModule}")`],
    {
      cwd,
      env: { ...process.env, DOTENV_CONFIG_PATH: "/dev/null" },
      encoding: "utf8",
    },
  );
  assert.equal(status, 0, stderr);
  return stderr;
}

function warningsFor(file: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "toolbridge-settings-"));
  try {
    writeFileSync(join(dir, "config.json"), JSON.stringify(file));
    return warningsIn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Settings that ToolBridge doesn't know", () => {
  const unknown: [string, unknown, string][] = [
    [
      "in another case",
      { tools: { passtools: true } },
      '"tools.passtools" (did you mean "tools.passTools"?)',
    ],
    [
      "in snake case",
      { performance: { connection_timeout: 5 } },
      '"performance.connection_timeout" (did you mean "performance.connectionTimeout"?)',
    ],
    [
      "outside their section",
      { passTools: true },
      '"passTools" (did you mean "tools.passTools"?)',
    ],
    [
      "in a section with the wrong name",
      { Tools: { passTools: true } },
      '"Tools" (did you mean "tools"?)',
    ],
    [
      "that were removed, all in one warning",
      { tools: { maxIterations: 5 }, performance: { maxBufferSize: 1 } },
      '"tools.maxIterations", "performance.maxBufferSize"',
    ],
    [
      "of a single model",
      { models: { "qwen2.5:7b": { passtools: true } } },
      '"models.qwen2.5:7b.passtools" (did you mean "models.qwen2.5:7b.passTools"?)',
    ],
    [
      "with the name of a method",
      { tools: { constructor: 1 } },
      '"tools.constructor"',
    ],
  ];
  for (const [name, file, warning] of unknown) {
    it(`warns about settings ${name}`, () => {
      const lines = warningsFor(file).trim().split("\n");
      assert.equal(lines.length, 1);
      assert.match(lines[0] ?? "", /^\[CONFIG\] .*config\.json/);
      assert.ok(lines[0]?.endsWith(`no effect: ${warning}`), lines[0]);
    });
  }

  it("says nothing about settings it knows, notes and test settings", () => {
    const known = {
      $schema: "x",
      _comments: { tools: "x" },
      version: "1.0.0",
      backends: {
        "//": "a note",
        modelsPath: "/models",
        defaultBaseUrls: { openai: "http://127.0.0.1:1/v1" },
      },
      models: {
        _comment: "x",
        any: { model: "m", passTools: true, toolFormat: "json" },
      },
      testing: { server: { proxyPort: 1 } },
    };
    assert.equal(warningsFor(known), "");
  });

  it("knows all settings of the config.json in the repository", () => {
    assert.equal(warningsIn(root), "");
  });
});
