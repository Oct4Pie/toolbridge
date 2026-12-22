import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "chai";
import { after, before, describe, it } from "mocha";

import { modelConverter } from "../../../translation/converters/modelConverter.js";
import { stopProcess } from "../../utils/stopProcess.js";

import type {
  OllamaModel,
  OpenAIModel,
} from "../../../translation/types/models.js";

const proxyEntry = join(fileURLToPath(import.meta.url), "../../../../index.js");

function openAIModel(
  id: string,
  extra: Record<string, unknown> = {},
): OpenAIModel {
  return {
    id,
    object: "model",
    created: 1,
    owned_by: "x",
    ...extra,
  } as unknown as OpenAIModel;
}

function ollamaModel(name: string, families: string[]): OllamaModel {
  return {
    name,
    model: name,
    modified_at: "2026-01-01T00:00:00Z",
    size: 1,
    digest: "d",
    details: { family: families[0] ?? "", families },
  } as OllamaModel;
}

describe("modelConverter vision", () => {
  for (const id of [
    "Qwen/Qwen2.5-VL-7B-Instruct",
    "qwen3-vl-30b",
    "llava-1.6",
    "pixtral-12b",
    "llama3.2-vision",
    "gpt-4o",
    "gpt-5.4-nano",
    "openai/gpt-5-mini",
    "o3",
    "o4-mini",
    "claude-sonnet-4-5",
    "claude-3-5-haiku-20241022",
    "anthropic/claude-opus-4.1",
    "gemini-2.5-flash",
    "google/gemini-2.5-pro",
  ]) {
    it(`treats ${id} as a vision model`, () => {
      expect(modelConverter.fromOpenAI(openAIModel(id)).capabilities.vision).to
        .be.true;
    });
  }

  for (const id of [
    "qwen3-coder",
    "devstral-small",
    "llama-3.3-70b",
    "gpt-oss-120b",
    "gpt-4o-audio-preview",
    "gpt-4o-realtime-preview",
    "gpt-4o-mini-tts",
    "gpt-4o-transcribe",
    "gpt-realtime",
    "gpt-image-1",
    "text-embedding-3-small",
    "o3-mini",
    "openai/o3-mini-high",
    "claude-2.1",
    "claude-instant-1.2",
    "gemini-embedding-001",
    "gemini-2.5-flash-preview-tts",
    "gemini-2.5-flash-image",
  ]) {
    it(`treats ${id} as text-only`, () => {
      expect(modelConverter.fromOpenAI(openAIModel(id)).capabilities.vision).to
        .be.false;
    });
  }

  it("trusts input_modalities from the backend over the name", () => {
    const withImage = openAIModel("plain-name", {
      architecture: { input_modalities: ["text", "image"] },
    });
    const textOnly = openAIModel("something-vl", {
      architecture: { input_modalities: ["text"] },
    });
    expect(modelConverter.fromOpenAI(withImage).capabilities.vision).to.be.true;
    expect(modelConverter.fromOpenAI(textOnly).capabilities.vision).to.be.false;
  });

  it("reads image support and context size from Anthropic's model list", () => {
    const anthropic = (id: string, supported: boolean): OpenAIModel =>
      openAIModel(id, {
        capabilities: { image_input: { supported } },
        max_input_tokens: 1000000,
      });
    const withImage = modelConverter.fromOpenAI(anthropic("new-name", true));
    const textOnly = modelConverter.fromOpenAI(anthropic("claude-x", false));
    expect(withImage.capabilities.vision).to.be.true;
    expect(textOnly.capabilities.vision).to.be.false;
    expect(modelConverter.toOpenAI(withImage).context_length).to.equal(1000000);
  });

  it("lists vision for an Ollama client", () => {
    const universal = modelConverter.fromOpenAI(openAIModel("qwen2.5-vl-7b"));
    expect(modelConverter.toOllama(universal).capabilities).to.include(
      "vision",
    );
  });

  it("reports image input to an OpenAI client", () => {
    const universal = modelConverter.fromOllama(
      ollamaModel("llava:7b", ["llama", "clip"]),
    );
    const architecture = (
      modelConverter.toOpenAI(universal) as unknown as {
        architecture: { modality: string; input_modalities: string[] };
      }
    ).architecture;
    expect(architecture.modality).to.equal("text+image->text");
    expect(architecture.input_modalities).to.deep.equal(["text", "image"]);
  });

  it("keeps text-only Ollama models text-only", () => {
    const universal = modelConverter.fromOllama(
      ollamaModel("qwen3:8b", ["qwen3"]),
    );
    expect(universal.capabilities.vision).to.be.false;
  });
});

describe("/api/show with an Ollama backend", function () {
  this.timeout(20_000);

  let dir: string;
  let backend: Server;
  let proxy: ChildProcess | undefined;
  let proxyPort: number;

  const listen = (server: Server): Promise<number> =>
    new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        resolve((server.address() as AddressInfo).port);
      });
    });

  before(async () => {
    backend = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/show") {
        res.end(
          JSON.stringify({
            details: { family: "gemma3", families: ["gemma3"] },
            capabilities: ["completion", "vision"],
          }),
        );
        return;
      }
      res.end(JSON.stringify({ models: [] }));
    });
    const backendPort = await listen(backend);
    const probe = createServer();
    proxyPort = await listen(probe);
    await new Promise((resolve) => probe.close(resolve));

    dir = mkdtempSync(join(tmpdir(), "toolbridge-show-"));
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        server: {
          defaultHost: "127.0.0.1",
          defaultPort: String(proxyPort),
          servingMode: "ollama",
        },
        backends: {
          defaultMode: "ollama",
          defaultBaseUrls: { ollama: `http://127.0.0.1:${backendPort}` },
        },
      }),
    );
    proxy = spawn(process.execPath, [proxyEntry], {
      cwd: dir,
      env: {
        ...process.env,
        DOTENV_CONFIG_PATH: "/dev/null",
        BACKEND_LLM_BASE_URL: "",
        OLLAMA_API_KEY: "",
        TOOLBRIDGE_GATEWAY: "",
        TOOLBRIDGE_API_KEYS: "",
      },
      stdio: "ignore",
    });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`http://127.0.0.1:${proxyPort}/healthz`)).ok) {
          return;
        }
      } catch {
        // Not listening yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("proxy did not start");
  });

  after(async () => {
    await stopProcess(proxy);
    await new Promise((resolve) => backend.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the backend's vision capability and adds tools", async () => {
    const response = await fetch(`http://127.0.0.1:${proxyPort}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gemma3:4b" }),
    });
    const body = (await response.json()) as { capabilities: string[] };
    expect(body.capabilities).to.include("vision");
    expect(body.capabilities).to.include("tools");
  });
});
