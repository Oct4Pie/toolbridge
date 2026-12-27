// Start ToolBridge and send one chat through it, from an unpacked bundle with
// its own launcher, or from a folder where the npm package is installed:
//
//   <bundle>/node/node scripts/release/smoke.mjs <bundle>
//   node scripts/release/smoke.mjs --npm <folder>
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const npm = process.argv[2] === "--npm";
const folder = resolve(process.argv[npm ? 3 : 2]);
const windows = process.platform === "win32";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

const backend = createServer((request, response) => {
  request.resume();
  response.setHeader("content-type", "application/json");
  response.end(
    JSON.stringify(
      request.url.endsWith("/chat/completions")
        ? {
            id: "smoke",
            object: "chat.completion",
            created: 0,
            model: "smoke",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "hello from the backend",
                },
                finish_reason: "stop",
              },
            ],
          }
        : { object: "list", data: [{ id: "smoke", object: "model" }] },
    ),
  );
});
const backendPort = await listen(backend);
const probe = createServer();
const port = await listen(probe);
probe.close();
await once(probe, "close");

const launcher = npm
  ? join(
      folder,
      "node_modules/.bin",
      windows ? "toolbridge-proxy.cmd" : "toolbridge-proxy",
    )
  : join(folder, windows ? "toolbridge.cmd" : "toolbridge.sh");
const args = npm ? ["start"] : [];
const proxy = spawn(
  windows ? "cmd.exe" : launcher,
  windows ? ["/d", "/c", launcher, ...args] : args,
  {
    cwd: tmpdir(), // The launcher has to find its own folder.
    env: {
      ...process.env,
      PROXY_PORT: String(port),
      BACKEND_LLM_API_KEY: "smoke",
      BACKEND_LLM_BASE_URL: `http://127.0.0.1:${backendPort}/v1`,
    },
    stdio: "inherit",
  },
);

let failure;
try {
  const url = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let attempt = 0; attempt < 120 && !healthy; attempt++) {
    if (proxy.exitCode !== null) {
      throw new Error(`ToolBridge exited with code ${proxy.exitCode}`);
    }
    healthy = await fetch(`${url}/healthz`).then(
      (response) => response.ok,
      () => false,
    );
    if (!healthy) {
      await sleep(250);
    }
  }
  if (!healthy) {
    throw new Error("ToolBridge did not answer within 30 seconds");
  }
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "smoke",
      messages: [{ role: "user", content: "hello" }],
    }),
  });
  const answer = await response.text();
  if (!response.ok || !answer.includes("hello from the backend")) {
    throw new Error(`Unexpected chat answer ${response.status}: ${answer}`);
  }
  // By default, other devices can't connect.
  for (const { address, family, internal } of Object.values(
    networkInterfaces(),
  ).flat()) {
    if (internal || family !== "IPv4") {
      continue;
    }
    const open = await fetch(`http://${address}:${port}/healthz`, {
      signal: AbortSignal.timeout(5000),
    }).then(
      () => true,
      () => false,
    );
    if (open) {
      throw new Error("ToolBridge can be reached from the network");
    }
  }
} catch (error) {
  failure = error;
}

if (windows) {
  // Ends cmd.exe and the node.exe it started.
  spawnSync("taskkill", ["/pid", String(proxy.pid), "/t", "/f"]);
} else {
  proxy.kill();
}
backend.close();
backend.closeAllConnections();
if (failure) {
  console.error(failure);
  process.exit(1);
}
console.log("ToolBridge starts and answers a chat request.");
process.exit(0);
