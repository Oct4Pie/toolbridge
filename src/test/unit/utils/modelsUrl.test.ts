import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { expect } from "chai";
import { describe, it } from "mocha";

import { resolveOpenAIModelsUrl } from "../../../utils/url/index.js";

const modelServiceModule = pathToFileURL(
  join(fileURLToPath(import.meta.url), "../../../../services/model/index.js"),
).href;
const axiosModule = import.meta.resolve("axios");

/** Lists models with `config.json` in a fresh directory and returns the URL axios was given. */
function modelsUrlWithConfig(backends: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "toolbridge-models-path-"));
  try {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ backends }));
    // An empty value counts as unset, so config.json decides the backend.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DOTENV_CONFIG_PATH: "/dev/null",
      BACKEND_LLM_BASE_URL: "",
      BACKEND_MODE: "",
    };
    const script = `
      const { default: axios } = await import(${JSON.stringify(axiosModule)});
      let url = "";
      axios.defaults.adapter = async (config) => {
        url = config.url;
        return { config, data: { object: "list", data: [] }, headers: {}, status: 200, statusText: "OK" };
      };
      const { modelService } = await import(${JSON.stringify(modelServiceModule)});
      await modelService.getUniversalModels("Bearer test");
      console.log("MODELS_URL=" + url);
    `;
    const output = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    // The logger writes to stdout too; take only the line printed above.
    return /^MODELS_URL=(.*)$/m.exec(output)?.[1] ?? "";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("resolveOpenAIModelsUrl", () => {
  it("keeps <base>/v1/models when no path is set", () => {
    for (const base of [
      "http://h/api",
      "http://h/api/",
      "http://h/api/v1",
      "http://h/api/v1/chat/completions",
    ]) {
      expect(resolveOpenAIModelsUrl(base), base).to.equal(
        "http://h/api/v1/models",
      );
    }
    expect(resolveOpenAIModelsUrl("http://h/api", "  ")).to.equal(
      "http://h/api/v1/models",
    );
  });

  it("appends a configured path to the base URL", () => {
    expect(resolveOpenAIModelsUrl("http://h/api/", "/openai/models")).to.equal(
      "http://h/api/openai/models",
    );
    expect(resolveOpenAIModelsUrl("http://h/api", "openai/models")).to.equal(
      "http://h/api/openai/models",
    );
  });

  it("uses an absolute URL verbatim", () => {
    expect(
      resolveOpenAIModelsUrl("http://h/api", "https://other/v2/models"),
    ).to.equal("https://other/v2/models");
  });
});

describe("backends.modelsPath", () => {
  it("fetches the model list from the configured path", () => {
    expect(
      modelsUrlWithConfig({
        defaultMode: "openai",
        defaultBaseUrls: { openai: "http://127.0.0.1:1/api" },
        modelsPath: "/openai/models",
      }),
    ).to.equal("http://127.0.0.1:1/api/openai/models");
  });

  it("fetches from an absolute URL verbatim", () => {
    expect(
      modelsUrlWithConfig({
        defaultMode: "openai",
        defaultBaseUrls: { openai: "http://127.0.0.1:1/api" },
        modelsPath: "http://127.0.0.1:2/catalog/models",
      }),
    ).to.equal("http://127.0.0.1:2/catalog/models");
  });

  it("keeps /v1/models when it is not set", () => {
    expect(
      modelsUrlWithConfig({
        defaultMode: "openai",
        defaultBaseUrls: { openai: "http://127.0.0.1:1/api" },
      }),
    ).to.equal("http://127.0.0.1:1/api/v1/models");
  });
});
