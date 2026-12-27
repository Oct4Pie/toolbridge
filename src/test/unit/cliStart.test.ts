import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";

import type { AddressInfo } from "node:net";

const cli = join(fileURLToPath(import.meta.url), "../../../cli.js");
const index = join(fileURLToPath(import.meta.url), "../../../index.js");

// Nothing listens on port 1.
const GATEWAY = {
  TOOLBRIDGE_GATEWAY: "true",
  GATEWAY_DATABASE_URL: "postgres://user:password@127.0.0.1:1/toolbridge",
  GATEWAY_REDIS_URL: "redis://127.0.0.1:1",
  GATEWAY_DYNAMODB_ENDPOINT: "http://127.0.0.1:1",
  GATEWAY_METRICS_TOKEN: "metrics-token-for-this-test-only",
  GATEWAY_ROUTES_JSON: JSON.stringify({
    providers: { local: { url: "http://127.0.0.1:1/v1" } },
    models: { m: ["local"] },
  }),
};

const KEYS = { TOOLBRIDGE_API_KEYS: "client-key-for-this-test-only" };

async function freePort(): Promise<number> {
  const server: Server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

describe("toolbridge-proxy start", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "toolbridge-start-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function runFile(
    file: string,
    env: Record<string, string>,
    ...args: string[]
  ) {
    const child = spawn(process.execPath, [file, ...args], {
      cwd: dir,
      env: {
        ...process.env,
        DOTENV_CONFIG_PATH: join(dir, ".env"),
        BACKEND_MODE: "",
        BACKEND_LLM_BASE_URL: "",
        BACKEND_LLM_API_KEY: "",
        OPENAI_API_KEY: "",
        PROXY_HOST: "",
        TOOLBRIDGE_API_KEYS: "",
        TOOLBRIDGE_ALLOW_UNAUTHENTICATED: "",
        TOOLBRIDGE_GATEWAY: "",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    return { child, exited: once(child, "close"), output: () => output };
  }

  function run(env: Record<string, string>, ...args: string[]) {
    return runFile(cli, env, ...args);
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

  /** The start's output up to the address that it listens on. */
  async function started(
    setup: {
      file?: string;
      env?: Record<string, string>;
      config?: object;
      args?: string[];
    } = {},
  ): Promise<{ address: string | undefined; output: string }> {
    if (setup.config) {
      writeFileSync(join(dir, "config.json"), JSON.stringify(setup.config));
    }
    const env: Record<string, string> = {
      BACKEND_MODE: "ollama",
      // Nothing listens on port 1.
      BACKEND_LLM_BASE_URL: "http://127.0.0.1:1",
      PROXY_PORT: String(await freePort()),
      ...setup.env,
    };
    const { child, exited, output } = runFile(
      setup.file ?? cli,
      env,
      "start",
      ...(setup.args ?? []),
    );
    try {
      for (let i = 0; i < 80 && child.exitCode === null; i++) {
        if (/Network: .*\n/.test(output())) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      child.kill();
      await exited;
    }
    // The banner shows what the server says that it is bound to.
    const address = /Binding address: ([^\s\x1b]+)/.exec(output())?.[1];
    return { address, output: output() };
  }

  it("lets only this computer connect", async () => {
    const { address, output } = await started();
    expect(address, output).to.equal("127.0.0.1");
    expect(output).to.include("Network: off");
    expect(output).not.to.include("WARNING: listening on");
  });

  it("needs no client keys for that in production", async () => {
    const { address, output } = await started({
      env: { NODE_ENV: "production" },
    });
    expect(address, output).to.equal("127.0.0.1");
  });

  it("does the same with a config.json that has no host", async () => {
    const { address, output } = await started({
      config: { server: { servingMode: "ollama" } },
    });
    expect(address, output).to.equal("127.0.0.1");
  });

  it("doesn't start without client keys where other devices can connect", async () => {
    for (const setup of [
      { env: { PROXY_HOST: "0.0.0.0" } },
      { env: { PROXY_HOST: "::" } },
      { args: ["--host", "0.0.0.0"] },
      { config: { server: { defaultHost: "0.0.0.0" } } },
      { file: index, config: { server: { defaultHost: "0.0.0.0" } } },
    ]) {
      const { address, output } = await started(setup);
      expect(address, output).to.equal(undefined);
      expect(output).to.include("TOOLBRIDGE_API_KEYS is required");
    }
  }).timeout(20_000);

  it("warns when that is allowed without client keys", async () => {
    const { address, output } = await started({
      env: { PROXY_HOST: "0.0.0.0", TOOLBRIDGE_ALLOW_UNAUTHENTICATED: "true" },
    });
    expect(address, output).to.equal("0.0.0.0");
    expect(output).to.include("WARNING: listening on 0.0.0.0");
  });

  it("listens where --host says, whatever PROXY_HOST is", async () => {
    const { address, output } = await started({
      env: { PROXY_HOST: "0.0.0.0" },
      args: ["--host", "127.0.0.1"],
    });
    expect(address, output).to.equal("127.0.0.1");
    const open = await started({ env: KEYS, args: ["--host", "0.0.0.0"] });
    expect(open.address, open.output).to.equal("0.0.0.0");
  });

  it("listens where config.json says", async () => {
    const { address, output } = await started({
      env: KEYS,
      config: { server: { defaultHost: "0.0.0.0" } },
    });
    expect(address, output).to.equal("0.0.0.0");
    expect(output).to.match(/Network: http/);
    expect(output).not.to.include("WARNING: listening on");
  });

  it("listens where PROXY_HOST says, whatever is in config.json", async () => {
    const { address, output } = await started({
      env: { ...KEYS, PROXY_HOST: "0.0.0.0" },
      config: { server: { defaultHost: "127.0.0.1" } },
    });
    expect(address, output).to.equal("0.0.0.0");
  });

  it("says so when PROXY_HOST isn't an address of this computer", async () => {
    for (const host of ["no-such-host.invalid", "192.0.2.1"]) {
      const { address, output } = await started({
        env: { ...KEYS, PROXY_HOST: host },
      });
      expect(address).to.equal(undefined);
      expect(output).to.include(`Cannot listen on ${host}. Set PROXY_HOST`);
    }
  });

  it("lets only this computer connect with npm start too", async () => {
    const { address, output } = await started({ file: index });
    expect(address, output).to.equal("127.0.0.1");
  });

  it("doesn't say that it runs when its port is in use", async () => {
    const other = createServer().listen(0, "127.0.0.1");
    await once(other, "listening");
    const { port } = other.address() as AddressInfo;
    try {
      for (const gateway of [{}, GATEWAY]) {
        const { child, exited, output } = run(
          { BACKEND_MODE: "ollama", PROXY_PORT: String(port), ...gateway },
          "start",
        );
        const timer = setTimeout(() => child.kill(), 5000);
        await exited;
        clearTimeout(timer);
        expect(child.exitCode, output()).to.be.greaterThan(0);
        expect(output()).to.match(/already in use/);
        expect(output()).not.to.match(/Running on port|gateway_listening/);
      }
    } finally {
      other.close();
    }
  }).timeout(20_000);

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
    expect(output()).to.match(
      /toolbridge-proxy start[^]*toolbridge-proxy doctor/,
    );
  });
});
