import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";

import type { AddressInfo } from "node:net";

const cli = join(fileURLToPath(import.meta.url), "../../../cli.js");

async function freePort(): Promise<number> {
  const server: Server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

describe("toolbridge start without a config.json", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "toolbridge-start-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(env: Record<string, string>, ...args: string[]) {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: dir,
      env: {
        ...process.env,
        DOTENV_CONFIG_PATH: join(dir, ".env"),
        BACKEND_MODE: "",
        BACKEND_LLM_BASE_URL: "",
        BACKEND_LLM_API_KEY: "",
        OPENAI_API_KEY: "",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    return { child, exited: once(child, "close"), output: () => output };
  }

  it("starts for a local Ollama with only BACKEND_MODE", async () => {
    const port = await freePort();
    const { child, exited, output } = run(
      {
        BACKEND_MODE: "ollama",
        PROXY_PORT: String(port),
        BACKEND_LLM_API_KEY: "key-for-another-service",
      },
      "start",
    );
    try {
      const url = `http://127.0.0.1:${port}`;
      let info: { target_backend?: string } | undefined;
      for (let i = 0; i < 80 && !info && child.exitCode === null; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        info = await fetch(url).then(
          (response) => response.json() as Promise<{ target_backend?: string }>,
          () => undefined,
        );
      }
      expect(info?.target_backend, output()).to.equal("http://localhost:11434");

      // Nobody chose an OpenAI-compatible URL, so that key stays here.
      const response = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-backend-format": "openai",
        },
        body: JSON.stringify({
          model: "m",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(await response.text()).to.include("not properly configured");
    } finally {
      child.kill();
      await exited;
    }
  });

  it("says once what is missing for another backend", async () => {
    const { child, exited, output } = run({}, "start");
    await exited;
    expect(child.exitCode).to.equal(2);
    expect(output().split("BACKEND_LLM_BASE_URL is required")).to.have.length(
      2,
    );
    expect(output()).to.include("BACKEND_MODE=ollama");
  });

  it("shows both commands in the help", async () => {
    const { child, exited, output } = run({}, "--help");
    await exited;
    expect(child.exitCode).to.equal(0);
    expect(output()).to.match(/toolbridge start[^]*toolbridge doctor/);
  });
});
