import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "chai";
import { describe, it } from "mocha";

import { stopProcess } from "../utils/stopProcess.js";

const proxyEntry = join(fileURLToPath(import.meta.url), "../../../index.js");

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** What the proxy prints until its banner lists the endpoints. */
async function startupOutput(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "toolbridge-banner-"));
  const port = await freePort();
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      server: { defaultHost: "127.0.0.1", defaultPort: String(port) },
      backends: {
        defaultMode: "openai",
        // Nothing listens on port 1, so the model warm-up fails at once.
        defaultBaseUrls: { openai: "http://127.0.0.1:1/v1" },
      },
    }),
  );
  const proxy = spawn(process.execPath, [proxyEntry], {
    cwd: dir,
    env: {
      ...process.env,
      DOTENV_CONFIG_PATH: "/dev/null",
      BACKEND_LLM_BASE_URL: "",
      BACKEND_LLM_API_KEY: "test-key",
      TOOLBRIDGE_GATEWAY: "",
      TOOLBRIDGE_API_KEYS: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks: Buffer[] = [];
  proxy.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  proxy.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
  try {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.includes("Available Endpoints") && text.includes("Local:")) {
        return text;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("the startup banner did not appear");
  } finally {
    await stopProcess(proxy);
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("startup output", function () {
  this.timeout(20_000);

  it("is plain ASCII, so a console without UTF-8 shows it intact", async () => {
    const output = await startupOutput();
    const nonAscii = [...new Set(output.match(/[^\x00-\x7F]/gu) ?? [])];
    expect(nonAscii, "characters outside ASCII").to.deep.equal([]);
  });
});
