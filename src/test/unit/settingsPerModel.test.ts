import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { after, before, describe, it } from "mocha";

import { SettingsPerModel } from "../../modelSettings.js";
import { stopProcess } from "../utils/stopProcess.js";

import type { AddressInfo } from "node:net";

const proxyEntry = join(fileURLToPath(import.meta.url), "../../../index.js");

const models = {
  "//": "a note",
  native: { passTools: true },
  small: { model: "qwen3:8b" },
  "small-native": { model: "qwen3:8b", passTools: true },
  gone: { model: "not-on-the-list" },
  json: { toolFormat: "json" },
};

const tool = {
  name: "get_weather",
  description: "Weather in a city",
  parameters: { type: "object", properties: { city: { type: "string" } } },
};
const tools = [{ type: "function", function: tool }];
const messages = [{ role: "user", content: "hi" }];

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

interface Sent {
  model?: string;
  name?: string;
  tools?: unknown[];
}

/** An OpenAI-compatible backend and Ollama in one, which notes what it gets. */
function backendServer(sent: Sent[]): Server {
  const answer = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    let body = "";
    for await (const chunk of req.setEncoding("utf8")) {
      body += chunk;
    }
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") {
      const ids = ["qwen3:8b", "native"];
      const details = { family: "qwen3" };
      res.end(
        JSON.stringify({
          data: ids.map((id) => ({ id })),
          models: ids.map((name) => ({ name, model: name, details })),
        }),
      );
      return;
    }
    const request = JSON.parse(body) as Sent;
    sent.push(request);
    const message = { role: "assistant", content: "ok" };
    res.end(
      JSON.stringify({
        model: request.model,
        message,
        done: true,
        choices: [{ index: 0, message, finish_reason: "stop" }],
      }),
    );
  };
  return createServer((req, res) => void answer(req, res));
}

for (const mode of ["openai", "ollama"]) {
  describe(`settings per model with an ${mode} backend`, function () {
    this.timeout(20_000);
    const dir = mkdtempSync(join(tmpdir(), "toolbridge-models-"));
    const sent: Sent[] = [];
    const backend = backendServer(sent);
    let proxy: ChildProcess;
    let base: string;

    before(async () => {
      const backendUrl = `http://127.0.0.1:${await listen(backend)}`;
      const port = await freePort();
      base = `http://127.0.0.1:${port}`;
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({ server: { servingMode: "ollama" }, models }),
      );
      proxy = spawn(process.execPath, [proxyEntry], {
        cwd: dir,
        env: {
          ...process.env,
          DOTENV_CONFIG_PATH: "/dev/null",
          BACKEND_MODE: mode,
          BACKEND_LLM_BASE_URL: backendUrl,
          BACKEND_LLM_API_KEY: "test-key",
          PROXY_HOST: "127.0.0.1",
          PROXY_PORT: String(port),
          TOOLBRIDGE_PASS_TOOLS: "",
          TOOLBRIDGE_GATEWAY: "",
          TOOLBRIDGE_API_KEYS: "",
        },
        stdio: "ignore",
      });
      for (let healthy = false; !healthy;) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        healthy = await fetch(`${base}/healthz`).then(
          ({ ok }) => ok,
          () => false,
        );
      }
    });

    after(async () => {
      await stopProcess(proxy);
      backend.close();
      rmSync(dir, { recursive: true, force: true });
    });

    async function post(
      path: string,
      body: object,
      headers: Record<string, string> = {},
    ): Promise<unknown> {
      sent.length = 0;
      const response = await fetch(base + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return JSON.parse(text);
    }

    const requests: [string, object][] = [
      ["/v1/chat/completions", { messages, tools }],
      [
        "/v1/messages",
        {
          max_tokens: 10,
          messages,
          tools: [{ name: tool.name, input_schema: tool.parameters }],
        },
      ],
      [
        "/v1/responses",
        { input: "hi", tools: [{ type: "function", ...tool }] },
      ],
      ["/api/chat", { messages, tools, stream: false }],
      ["/api/generate", { prompt: "hi", tools, stream: false }],
    ];
    const cases: [string, string, boolean][] = [
      ["qwen3:8b", "qwen3:8b", false],
      ["native", "native", true],
      ["native:latest", "native:latest", true],
      ["small", "qwen3:8b", false],
      ["small-native", "qwen3:8b", true],
    ];
    for (const [path, body] of requests) {
      it(`uses them for ${path}`, async () => {
        for (const [model, name, native] of cases) {
          await post(path, { ...body, model });
          assert.equal(sent.length, 1);
          assert.equal(sent[0]?.model, name, model);
          assert.equal(Boolean(sent[0]?.tools), native, model);
        }
      });
    }

    it("uses the format of the model for its calls", async () => {
      const isJson = (): boolean =>
        JSON.stringify(sent[0]).includes("strict JSON");
      for (const [path, body] of requests) {
        await post(path, { ...body, model: "json" });
        assert.equal(isJson(), true, path);
        await post(path, { ...body, model: "small" });
        assert.equal(isJson(), false, path);
      }
      const [path, body] = requests[0] ?? ["", {}];
      const request = { ...body, model: "json" };
      await post(path, request, { "x-toolbridge-tool-format": "xml" });
      assert.equal(isJson(), false);
      await post(path, request, { "x-toolbridge-tool-format": "yaml" });
      assert.equal(isJson(), true);
    });

    it("lets the header of a request decide", async () => {
      for (const [model, native] of [
        ["native", false],
        ["small", true],
      ] as const) {
        await post(
          "/v1/chat/completions",
          { model, messages, tools },
          { "x-toolbridge-pass-tools": String(native) },
        );
        assert.equal(Boolean(sent[0]?.tools), native, model);
      }
    });

    it("estimates tokens with the tool instructions only if it adds them", async () => {
      const count = async (model: string): Promise<number> => {
        const reply = await post("/v1/messages/count_tokens", {
          ...requests[1]?.[1],
          model,
        });
        return (reply as { input_tokens: number }).input_tokens;
      };
      assert.ok((await count("small")) > 2 * (await count("small-native")));
    });

    it("has the names of models the backend has in the model lists", async () => {
      const names = ["qwen3:8b", "native", "small", "small-native"];
      const get = async (path: string): Promise<unknown> =>
        (await fetch(base + path)).json();
      const openai = (await get("/v1/models")) as { data: { id: string }[] };
      assert.deepEqual(
        openai.data.map(({ id }) => id),
        names,
      );
      const ollama = (await get("/api/tags")) as { models: { name: string }[] };
      assert.deepEqual(
        ollama.models.map(({ name }) => name),
        names,
      );
      assert.equal(
        ((await get("/v1/models/small")) as { id: string }).id,
        "small",
      );
    });

    it("finds the model for /api/show", async () => {
      await post("/api/show", { model: "small" });
      const names = sent.map(({ name }) => name);
      assert.deepEqual(names, mode === "ollama" ? ["qwen3:8b"] : []);
    });
  });
}

describe("mistakes in the settings per model", () => {
  const wrong: [string, unknown, string][] = [
    ["a list", [], "models in config.json has to be an object"],
    ["no object", { a: true }, 'models["a"] has to be an object'],
    [
      "true in quotes",
      { a: { passTools: "true" } },
      'models["a"].passTools has to be true or false, not "true"',
    ],
    [
      "an unknown format",
      { a: { toolFormat: "yaml" } },
      'models["a"].toolFormat has to be "xml" or "json", not "yaml"',
    ],
    [
      "no name",
      { a: { model: "" } },
      'models["a"].model has to be the name of a model, not ""',
    ],
  ];
  for (const [name, section, message] of wrong) {
    it(`refuses ${name}`, () => {
      assert.throws(
        () => new SettingsPerModel(section),
        (error: Error) => error.message.includes(message),
      );
    });
  }

  it("names all of them", () => {
    assert.throws(
      () => new SettingsPerModel({ a: 1, b: { model: 2 } }),
      /models\["a"\].*; models\["b"\]\.model/,
    );
  });
});
