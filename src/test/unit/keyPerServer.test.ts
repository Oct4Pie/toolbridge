import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "chai";
import { after, afterEach, before, describe, it } from "mocha";

import { stopProcess } from "../utils/stopProcess.js";

import type { AddressInfo } from "node:net";

const proxyEntry = join(fileURLToPath(import.meta.url), "../../../index.js");
const chat = { model: "m", messages: [{ role: "user", content: "hi" }] };

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  server.close();
  await once(server, "close");
  return port;
}

describe("the API key each server gets", function () {
  this.timeout(20_000);

  let dir: string;
  let backend: Server;
  let backendUrl: string;
  let proxy: ChildProcess | undefined;
  let received: string[] = [];

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "toolbridge-keys-"));
    backend = createServer((req, res) => {
      received.push(`${req.url} ${req.headers.authorization}`);
      req.resume().on("end", () => {
        res.setHeader("content-type", "application/json");
        const message = { role: "assistant", content: "ok" };
        res.end(
          JSON.stringify({ message, done: true, choices: [{ message }] }),
        );
      });
    });
    backendUrl = `http://127.0.0.1:${await listen(backend)}`;
  });

  afterEach(async () => {
    if (proxy) {
      await stopProcess(proxy);
    }
  });

  after(() => {
    backend.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Starts a proxy, and returns what the backend gets for each request. */
  async function start(mode: "openai" | "ollama", baseUrl = "") {
    const port = await freePort();
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        backends: {
          defaultBaseUrls: {
            openai: `${backendUrl}/not-ollama`,
            ollama: `${backendUrl}/local`,
          },
        },
      }),
    );
    proxy = spawn(process.execPath, [proxyEntry], {
      cwd: dir,
      env: {
        ...process.env,
        DOTENV_CONFIG_PATH: "/dev/null",
        PROXY_PORT: String(port),
        BACKEND_MODE: mode,
        BACKEND_LLM_BASE_URL: baseUrl,
        BACKEND_LLM_API_KEY: "openai-key",
        OLLAMA_API_KEY: "ollama-key",
        TOOLBRIDGE_GATEWAY: "",
        TOOLBRIDGE_API_KEYS: "",
      },
      stdio: "ignore",
    });
    const url = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      up = await fetch(`${url}/healthz`).then(
        (response) => response.ok,
        () => false,
      );
    }
    expect(up, "the proxy did not start").to.equal(true);
    return async (
      path: string,
      body: object = chat,
      headers: Record<string, string> = {},
    ): Promise<string[]> => {
      received = [];
      await fetch(url + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer client-key",
          ...headers,
        },
        body: JSON.stringify(body),
      });
      return received;
    };
  }

  const embed = { model: "m", input: "hi" };
  const as = (format: string) => ({ "x-backend-format": format });

  it("is its own when each format has a server", async () => {
    const ollama = await start("ollama");
    expect(await ollama("/v1/chat/completions")).to.deep.equal([
      "/local/api/chat Bearer ollama-key",
    ]);
    expect(
      await ollama("/v1/chat/completions", chat, as("openai")),
    ).to.deep.equal(["/not-ollama/v1/chat/completions Bearer openai-key"]);
    expect(await ollama("/v1/embeddings", embed)).to.deep.equal([
      "/local/v1/embeddings Bearer ollama-key",
    ]);
  });

  it("doesn't depend on the words in the URL", async () => {
    const openai = await start("openai");
    const expected = ["/not-ollama/v1/chat/completions Bearer openai-key"];
    expect(await openai("/v1/chat/completions")).to.deep.equal(expected);
    expect(await openai("/api/chat")).to.deep.equal(expected);
    expect(
      await openai("/api/generate", { model: "m", prompt: "hi" }),
    ).to.deep.equal(expected);
    expect(
      await openai("/api/chat", chat, { authorization: "Bearer ollama" }),
    ).to.deep.equal(expected);
    expect(
      await openai("/v1/chat/completions", chat, as("ollama")),
    ).to.deep.equal(["/local/api/chat Bearer ollama-key"]);
  });

  it("is the same in both formats when BACKEND_LLM_BASE_URL sets one server", async () => {
    const ollama = await start("ollama", `${backendUrl}/one`);
    for (const format of ["openai", "ollama"]) {
      const [request] = await ollama("/v1/chat/completions", chat, as(format));
      expect(request, format).to.match(/^\/one\/.* Bearer ollama-key$/);
    }
  });
});
