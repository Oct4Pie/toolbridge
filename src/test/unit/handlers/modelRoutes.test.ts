import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "chai";
import { after, before, describe, it } from "mocha";

import { findToolCalls } from "../../../parsers/callDetector.js";
import { stopProcess } from "../../utils/stopProcess.js";

import type { AddressInfo } from "node:net";

const proxyEntry = join(fileURLToPath(import.meta.url), "../../../../index.js");
const NAMES = ["plain", "openai/gpt-4o", "org/team/model"];

describe("Model details over HTTP", function () {
  this.timeout(20_000);

  let dir: string;
  let backend: Server;
  let proxy: ChildProcess | undefined;
  let base = "";

  const listen = (server: Server): Promise<number> =>
    new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        resolve((server.address() as AddressInfo).port);
      });
    });

  before(async () => {
    backend = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      const data = NAMES.map((id) => ({ id, max_model_len: 40_960 }));
      res.end(JSON.stringify({ object: "list", data }));
    });
    const backendUrl = `http://127.0.0.1:${await listen(backend)}/v1`;
    const probe = createServer();
    const port = await listen(probe);
    await new Promise((resolve) => probe.close(resolve));
    base = `http://127.0.0.1:${port}`;

    dir = mkdtempSync(join(tmpdir(), "toolbridge-models-"));
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        server: {
          defaultHost: "127.0.0.1",
          defaultPort: String(port),
          servingMode: "ollama",
        },
        backends: {
          defaultMode: "openai",
          defaultBaseUrls: { openai: backendUrl },
        },
      }),
    );
    proxy = spawn(process.execPath, [proxyEntry], {
      cwd: dir,
      env: {
        ...process.env,
        DOTENV_CONFIG_PATH: "/dev/null",
        BACKEND_LLM_API_KEY: "test",
        BACKEND_LLM_BASE_URL: "",
        BACKEND_MODE: "",
        TOOLBRIDGE_GATEWAY: "",
        TOOLBRIDGE_API_KEYS: "",
      },
      stdio: "ignore",
    });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${base}/healthz`)).ok) {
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

  for (const name of [...NAMES, "openai%2Fgpt-4o"]) {
    it(`finds ${name} on /v1/models`, async () => {
      const reply = await fetch(`${base}/v1/models/${name}`);
      expect(reply.status).to.equal(200);
      expect(await reply.json()).to.include({ id: decodeURIComponent(name) });
    });
  }

  it("answers 404 for an unknown name with a slash", async () => {
    const reply = await fetch(`${base}/v1/models/openai/unknown`);
    expect(reply.status).to.equal(404);
    expect(await reply.text()).to.include("openai/unknown");
  });

  it("gives what is known on /api/show, and nothing else", async () => {
    const reply = await fetch(`${base}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-4o" }),
    });
    expect(await reply.json()).to.deep.include({
      model_info: {
        "general.architecture": "gpt",
        "gpt.context_length": 40_960,
      },
      license: "",
      parameters: "",
    });
  });

  it("describes a format on /api/show that ToolBridge reads", async () => {
    const reply = await fetch(`${base}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "plain" }),
    });
    const { template } = (await reply.json()) as { template: string };
    expect(findToolCalls(template, ["tool_name"]).calls).to.deep.equal([
      { name: "tool_name", arguments: { param: "value" } },
    ]);
  });
});
