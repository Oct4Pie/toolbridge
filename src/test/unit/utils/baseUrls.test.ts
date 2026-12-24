import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "chai";
import { after, before, describe, it } from "mocha";

import { addPath } from "../../../utils/url/addPath.js";
import {
  joinOpenAIApiPath,
  resolveOpenAIChatUrl,
  resolveOpenAIModelsUrl,
} from "../../../utils/url/index.js";
import { stopProcess } from "../../utils/stopProcess.js";

import type { AddressInfo } from "node:net";

const proxyEntry = join(fileURLToPath(import.meta.url), "../../../../index.js");

describe("addPath", () => {
  for (const [base, path, expected] of [
    ["http://x", "/a", "http://x/a"],
    ["http://x//", "/a", "http://x/a"],
    ["http://x/b/?k=1", "/a", "http://x/b/a?k=1"],
    ["http://x?k=1", "/a?b=2", "http://x/a?b=2&k=1"],
    ["http://x/a/?k=1?2", "", "http://x/a?k=1?2"],
  ] as const) {
    it(`adds "${path}" to ${base}`, () => {
      expect(addPath(base, path)).to.equal(expected);
    });
  }
});

describe("a base URL with a query", () => {
  const query = "?api-version=1";

  for (const [base, address] of [
    ["https://x", "https://x/v1"],
    ["https://x/v1", "https://x/v1"],
    ["https://x/v1/", "https://x/v1"],
    ["https://x/y/chat/completions", "https://x/y"],
  ] as const) {
    it(`keeps it at the end for chats and models: ${base}`, () => {
      expect(resolveOpenAIChatUrl(base + query)).to.equal(
        `${address}/chat/completions${query}`,
      );
      expect(joinOpenAIApiPath(base + query, "/models")).to.equal(
        `${address.replace(/\/v1$/, "")}/v1/models${query}`,
      );
    });
  }

  it("keeps it at the end for paths from the configuration", () => {
    expect(resolveOpenAIChatUrl(`https://x/${query}`, "/chat?a=1")).to.equal(
      "https://x/chat?a=1&api-version=1",
    );
    expect(resolveOpenAIModelsUrl(`https://x/${query}`, "/list")).to.equal(
      `https://x/list${query}`,
    );
  });
});

const chat = { model: "m", messages: [{ role: "user", content: "hi" }] };
const embedding = { model: "m", input: "hi" };
const openaiRoutes: [string, string, object | undefined][] = [
  ["/v1/models", "/v1/models", undefined],
  ["/v1/chat/completions", "/v1/chat/completions", chat],
  ["/v1/embeddings", "/v1/embeddings", embedding],
];
const ollamaRoutes: typeof openaiRoutes = [
  ["/v1/models", "/api/tags", undefined],
  ["/v1/chat/completions", "/api/chat", chat],
  ["/v1/embeddings", "/v1/embeddings", embedding],
  ["/api/show", "/api/show", { model: "m" }],
  ["/api/embed", "/api/embed", embedding],
  ["/api/ps", "/api/ps", undefined],
];

for (const { mode, base, address, query, routes } of [
  {
    mode: "openai",
    base: "/llm/v1/?k=1",
    address: "/llm",
    query: "?k=1",
    routes: openaiRoutes,
  },
  {
    mode: "ollama",
    base: "/llm/?k=1",
    address: "/llm",
    query: "?k=1",
    routes: ollamaRoutes,
  },
  {
    mode: "ollama",
    base: "/",
    address: "",
    query: "",
    routes: ollamaRoutes,
  },
]) {
  describe(`requests to an ${mode} backend at ${base}`, function () {
    this.timeout(20_000);

    const asked: string[] = [];
    let backend: Server;
    let proxy: ChildProcess | undefined;
    let dir: string;
    let proxyUrl: string;

    const listen = (server: Server): Promise<number> =>
      new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          resolve((server.address() as AddressInfo).port);
        });
      });

    before(async () => {
      backend = createServer((req, res) => {
        asked.push(req.url ?? "");
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [], models: [], choices: [] }));
      });
      const backendPort = await listen(backend);
      const probe = createServer();
      const port = await listen(probe);
      await new Promise((resolve) => probe.close(resolve));
      proxyUrl = `http://127.0.0.1:${port}`;
      dir = mkdtempSync(join(tmpdir(), "toolbridge-urls-"));
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
          server: {
            defaultHost: "127.0.0.1",
            defaultPort: String(port),
            servingMode: mode,
          },
          backends: {
            defaultMode: mode,
            defaultBaseUrls: {
              [mode]: `http://127.0.0.1:${backendPort}${base}`,
            },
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
          OLLAMA_API_KEY: "",
          TOOLBRIDGE_GATEWAY: "",
          TOOLBRIDGE_API_KEYS: "",
        },
        stdio: "ignore",
      });
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          if ((await fetch(`${proxyUrl}/healthz`)).ok) {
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

    for (const [route, path, body] of routes) {
      it(`sends ${route} to ${address}${path}${query}`, async () => {
        const reply = await fetch(proxyUrl + route, {
          method: body ? "POST" : "GET",
          headers: { "content-type": "application/json" },
          ...(body && { body: JSON.stringify(body) }),
        });
        await reply.text();
        expect(asked).to.include(`${address}${path}${query}`);
        expect(new Set(asked).size, asked.join()).to.be.at.most(routes.length);
      });
    }
  });
}
