import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "chai";
import { after, before, describe, it } from "mocha";

import { stopProcess } from "../utils/stopProcess.js";

const proxyEntry = join(fileURLToPath(import.meta.url), "../../../index.js");

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForHealth(url: string, deadline: number): Promise<number> {
  const started = Date.now();
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return Date.now() - started;
      }
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${url} did not answer before the deadline`);
}

describe("startup with a backend that does not answer", function () {
  this.timeout(20_000);

  let dir: string;
  let backend: Server;
  let proxy: ChildProcess | undefined;
  let proxyPort: number;

  before(async () => {
    // Accepts connections and never answers, like a hung backend.
    backend = createServer(() => {});
    const backendPort = await listen(backend);
    proxyPort = await freePort();

    dir = mkdtempSync(join(tmpdir(), "toolbridge-startup-"));
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        server: {
          defaultHost: "127.0.0.1",
          defaultPort: String(proxyPort),
        },
        backends: {
          defaultMode: "openai",
          defaultBaseUrls: { openai: `http://127.0.0.1:${backendPort}/v1` },
        },
      }),
    );

    proxy = spawn(process.execPath, [proxyEntry], {
      cwd: dir,
      env: {
        ...process.env,
        DOTENV_CONFIG_PATH: "/dev/null",
        BACKEND_LLM_BASE_URL: "",
        BACKEND_LLM_API_KEY: "test-key",
        TOOLBRIDGE_GATEWAY: "",
        TOOLBRIDGE_API_KEYS: "",
      },
      stdio: "ignore",
    });
  });

  after(async () => {
    await stopProcess(proxy);
    backend.closeAllConnections();
    await new Promise((resolve) => backend.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  it("accepts connections before the model list arrives", async () => {
    const elapsed = await waitForHealth(
      `http://127.0.0.1:${proxyPort}/healthz`,
      Date.now() + 10_000,
    );
    expect(elapsed).to.be.below(10_000);
  });
});
