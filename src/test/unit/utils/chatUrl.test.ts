import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { expect } from "chai";
import { describe, it } from "mocha";

import { resolveOpenAIChatUrl } from "../../../utils/url/chatUrl.js";

const backendServiceModule = pathToFileURL(
  join(
    fileURLToPath(import.meta.url),
    "../../../../services/backendService.js",
  ),
).href;
const axiosModule = import.meta.resolve("axios");

/** Sends one chat request with `config.json` in a fresh directory and returns the URL axios was given. */
function chatUrlWithConfig(backends: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "toolbridge-chat-path-"));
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
        return { config, data: { choices: [{}] }, headers: {}, status: 200, statusText: "OK" };
      };
      const { backendService } = await import(${JSON.stringify(backendServiceModule)});
      await backendService.sendRequest({ model: "m", messages: [] }, false, "openai", "openai");
      console.log(url);
    `;
    return execFileSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("resolveOpenAIChatUrl", () => {
  it("keeps the existing URLs for the default chat path", () => {
    expect(resolveOpenAIChatUrl("https://api.example/v1")).to.equal(
      "https://api.example/v1/chat/completions",
    );
    expect(resolveOpenAIChatUrl("https://api.example/v1/")).to.equal(
      "https://api.example/v1/chat/completions",
    );
    expect(resolveOpenAIChatUrl("https://api.example/api")).to.equal(
      "https://api.example/api/v1/chat/completions",
    );
    expect(
      resolveOpenAIChatUrl("https://api.example/v1/chat/completions"),
    ).to.equal("https://api.example/v1/chat/completions");
    expect(
      resolveOpenAIChatUrl("https://api.example/v1", "chat/completions"),
    ).to.equal("https://api.example/v1/chat/completions");
  });

  it("appends a non-default chat path to the base URL", () => {
    expect(
      resolveOpenAIChatUrl(
        "https://gw.example/api",
        "/openai/chat/completions",
      ),
    ).to.equal("https://gw.example/api/openai/chat/completions");
    expect(resolveOpenAIChatUrl("https://gw.example/api/", "chat")).to.equal(
      "https://gw.example/api/chat",
    );
  });

  it("uses an absolute chat URL verbatim", () => {
    expect(
      resolveOpenAIChatUrl(
        "https://gw.example/api",
        "https://chat.example/openai/chat/completions",
      ),
    ).to.equal("https://chat.example/openai/chat/completions");
  });

  it("returns an empty URL when no base URL is configured", () => {
    expect(resolveOpenAIChatUrl("")).to.equal("");
    expect(resolveOpenAIChatUrl("", "/custom")).to.equal("");
  });
});

describe("backends.defaultChatPath", () => {
  it("sends chat requests to the configured path", () => {
    expect(
      chatUrlWithConfig({
        defaultMode: "openai",
        defaultBaseUrls: { openai: "http://127.0.0.1:1/api" },
        defaultChatPath: "/openai/chat/completions",
      }),
    ).to.equal("http://127.0.0.1:1/api/openai/chat/completions");
  });

  it("sends chat requests to an absolute chat URL", () => {
    expect(
      chatUrlWithConfig({
        defaultMode: "openai",
        defaultBaseUrls: { openai: "http://127.0.0.1:1/api" },
        defaultChatPath: "http://127.0.0.1:2/openai/chat/completions",
      }),
    ).to.equal("http://127.0.0.1:2/openai/chat/completions");
  });

  it("keeps the default route when defaultChatPath is the default", () => {
    expect(
      chatUrlWithConfig({
        defaultMode: "openai",
        defaultBaseUrls: { openai: "http://127.0.0.1:1/v1" },
      }),
    ).to.equal("http://127.0.0.1:1/v1/chat/completions");
  });
});
