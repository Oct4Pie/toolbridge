import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { devNull } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { Worker } from "node:worker_threads";

import {
  connect,
  endpoint,
  inspect,
  send,
  stopOnMistake,
  type Options,
  type ToolBridge,
} from "./doctor.js";
import { requestFailure } from "./failures.js";
import { probesFor } from "./probes.js";

const startTimeout = 20_000;

/** ToolBridge sends every request to the backend as a chat. */
const protocol = "chat";
const allChecks = [true, false].flatMap((passTools) =>
  [false, true].flatMap((stream) =>
    probesFor(protocol).map((probe) => ({ passTools, stream, probe })),
  ),
);

export interface Check {
  id: string;
  passTools: boolean;
  passed: boolean;
  detail: string;
}

export interface Recommendation {
  model: string;
  checks: Check[];
  /** Missing if the model makes no tool calls with either setting. */
  passTools?: boolean;
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

/** Runs ToolBridge in a thread, which can't outlive Doctor. */
async function startToolBridge({
  url,
  key,
}: Options): Promise<ToolBridge & { stop: () => Promise<unknown> }> {
  const port = await freePort();
  const own = { url: `http://127.0.0.1:${port}`, key: randomUUID() };
  const worker = new Worker(new URL("../index.js", import.meta.url), {
    env: {
      ...process.env,
      DOTENV_CONFIG_PATH: devNull,
      TOOLBRIDGE_GATEWAY: "",
      TOOLBRIDGE_API_KEYS: own.key,
      BACKEND_MODE: "openai",
      BACKEND_LLM_BASE_URL: endpoint(url, "").href,
      BACKEND_LLM_API_KEY: key ?? "none",
      PROXY_HOST: "127.0.0.1",
      PROXY_PORT: String(port),
    },
    stdout: true,
    stderr: true,
  });
  const state = { stopped: false, problem: "It did not answer." };
  worker.stdout.resume();
  worker.stderr.on("data", (text) => (state.problem = String(text).trim()));
  worker.on("error", (error) => (state.problem = (error as Error).message));
  worker.on("exit", () => (state.stopped = true));

  const deadline = Date.now() + startTimeout;
  while (!state.stopped && Date.now() < deadline) {
    const health = await fetch(`${own.url}/healthz`).catch(() => undefined);
    if (health?.ok) {
      return { ...own, stop: () => worker.terminate() };
    }
    await sleep(50);
  }
  await worker.terminate();
  throw new Error(`Could not start ToolBridge to test it. ${state.problem}`);
}

/** Compares both settings of passTools, with the chat checks through ToolBridge. */
export async function recommendPassTools(
  options: Options & { onCheck?: (check: Check) => void },
): Promise<Recommendation> {
  const { model, server } = await connect(options);
  const toolBridge = await startToolBridge(options);
  const checks: Check[] = [];
  let calls = 0;
  try {
    for (const { passTools, stream, probe } of allChecks) {
      const through = { ...toolBridge, passTools };
      const { verdict, detail } = await send(
        { ...options, protocol, model, server, through },
        probe,
        { stream },
      )
        .then((reply) => inspect(protocol, probe, reply))
        .catch(requestFailure);
      stopOnMistake(server);
      const passed = verdict === "pass";
      calls += passed ? probe.expected.length : 0;
      const id = `${stream ? "sse" : "json"}/${probe.id}`;
      const check = { id, passTools, passed, detail };
      options.onCheck?.(check);
      checks.push(check);
    }
  } finally {
    await toolBridge.stop();
  }
  if (!calls) {
    return { model, checks };
  }
  const passed = (passTools: boolean) =>
    checks.filter((check) => check.passed && check.passTools === passTools)
      .length;
  // With the same result, native calls have the shorter prompt.
  return { model, checks, passTools: passed(true) >= passed(false) };
}
