import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { Agent, createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { expect } from "chai";
import { afterEach, before, beforeEach, describe, it } from "mocha";

import type { AddressInfo } from "node:net";

const proxyEntry = join(fileURLToPath(import.meta.url), "../../../index.js");

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

const chunk = (delta: object, finish: string | null = null): string =>
  `data: ${JSON.stringify({
    id: "x",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;

describe("a proxy that is told to stop", function () {
  this.timeout(20_000);

  let dir: string;
  let backend: Server;
  let proxy: ChildProcess;
  let port: number;
  let ended: number | undefined;

  before(function () {
    // Windows has no signals: it ends the process at once.
    if (process.platform === "win32") {
      this.skip();
    }
  });

  beforeEach(async () => {
    // Streams "one ", and "two" a second later.
    backend = createServer((incoming, response) => {
      incoming.resume();
      if (incoming.method === "GET") {
        response.end('{"data":[]}');
        return;
      }
      response.setHeader("content-type", "text/event-stream");
      response.write(chunk({ content: "one " }));
      setTimeout(() => {
        response.write(chunk({ content: "two" }));
        response.end(`${chunk({}, "stop")}data: [DONE]\n\n`);
      }, 1000);
    });
    const backendPort = await listen(backend);
    const probe = createServer();
    port = await listen(probe);
    probe.close();
    await once(probe, "close");

    dir = mkdtempSync(join(tmpdir(), "toolbridge-stop-"));
    proxy = spawn(process.execPath, [proxyEntry], {
      cwd: dir,
      env: {
        ...process.env,
        DOTENV_CONFIG_PATH: "/dev/null",
        BACKEND_MODE: "openai",
        BACKEND_LLM_BASE_URL: `http://127.0.0.1:${backendPort}/v1`,
        BACKEND_LLM_API_KEY: "test-key",
        PROXY_PORT: String(port),
        TOOLBRIDGE_GATEWAY: "",
        TOOLBRIDGE_API_KEYS: "",
      },
      stdio: "ignore",
    });
    ended = undefined;
    proxy.once("exit", () => (ended = Date.now()));
    for (let i = 0; i < 100; i++) {
      const up = await fetch(`http://127.0.0.1:${port}/healthz`).then(
        (response) => response.ok,
        () => false,
      );
      if (up) {
        return;
      }
      await sleep(100);
    }
    throw new Error("the proxy did not start");
  });

  afterEach(async () => {
    if (ended === undefined) {
      proxy.kill("SIGKILL");
      await once(proxy, "exit");
    }
    backend.closeAllConnections();
    backend.close();
    rmSync(dir, { recursive: true, force: true });
  });

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    it(`exits by itself on ${signal}`, async () => {
      const start = Date.now();
      proxy.kill(signal);
      const [code] = (await once(proxy, "exit")) as [number | null];
      // Not ended by the signal: as process 1 of a container it wouldn't be.
      expect(code).to.equal(0);
      expect(Date.now() - start).to.be.below(2000);
    });
  }

  it("finishes a running reply first, and takes no new requests", async () => {
    const agent = new Agent({ keepAlive: true });
    const client = request({
      agent,
      port,
      host: "127.0.0.1",
      path: "/v1/chat/completions",
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    client.end(
      JSON.stringify({
        model: "m",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    const [response] = await once(client, "response");
    let reply = "";
    response.on("data", (data: Buffer) => (reply += data.toString()));
    await once(response, "data");
    proxy.kill("SIGTERM");
    await sleep(200);
    const refused = await fetch(`http://127.0.0.1:${port}/healthz`).then(
      () => false,
      () => true,
    );
    expect(refused, "refuses new connections").to.equal(true);

    await once(response, "end");
    const done = Date.now();
    expect(reply).to.include("two").and.to.include("[DONE]");
    if (ended === undefined) {
      await once(proxy, "exit");
    }
    expect(proxy.exitCode).to.equal(0);
    expect((ended ?? 0) - done).to.be.below(2000);
    agent.destroy();
  });
});
