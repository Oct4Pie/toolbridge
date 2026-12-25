import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { probesFor, type Probe } from "../../../doctor/probes.js";

import type { AddressInfo } from "node:net";

const cli = fileURLToPath(new URL("../../../cli.js", import.meta.url));
const model = "scripted";

interface ChatRequest {
  model: string;
  stream: boolean;
  tools?: unknown[];
  messages: unknown[];
}

type Reply = { status: number; error: string } | object;

const nativeCalls = ({ expected, reply }: Probe): Reply =>
  expected.length
    ? {
        content: null,
        tool_calls: expected.map(({ name, args }, index) => ({
          index,
          id: `call_${index}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        })),
      }
    : { content: reply };

const xmlCalls = ({ expected, reply }: Probe): Reply => {
  const calls = expected.map(({ name, args }) => {
    const parameters = Object.entries(args as object).map(
      ([key, value]) =>
        `<${key}>${typeof value === "string" ? value : JSON.stringify(value)}</${key}>`,
    );
    return `<${name}>${parameters.join("")}</${name}>`;
  });
  return {
    content: calls.length
      ? `<toolbridge_calls>${calls.join("")}</toolbridge_calls>`
      : reply,
  };
};

const textOnly = ({ reply }: Probe): Reply => ({ content: reply ?? "No." });
const refused = (): Reply => ({
  status: 400,
  error: `${model} does not support tools`,
});

interface Model {
  native: (probe: Probe) => Reply;
  xml: (probe: Probe) => Reply;
  key?: string;
}

function serverOf(
  { native, xml, key }: Model,
  requests: ChatRequest[],
): RequestListener {
  return (req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const refuse = (status: number, message: string) =>
        res.writeHead(status).end(JSON.stringify({ error: { message } }));
      if (req.method === "GET") {
        res.end(JSON.stringify({ data: [{ id: model }] }));
        return;
      }
      if (key && req.headers.authorization !== `Bearer ${key}`) {
        refuse(401, "wrong key");
        return;
      }
      const request = JSON.parse(body) as ChatRequest;
      requests.push(request);
      if (request.model !== model) {
        refuse(404, `model '${request.model}' not found`);
        return;
      }
      const asked = JSON.stringify(request.messages);
      const probe = probesFor("chat").find(({ prompt }) =>
        asked.includes(JSON.stringify(prompt).slice(1, -1)),
      );
      assert.ok(probe, asked);
      const message = (request.tools ? native : xml)(probe);
      if ("status" in message) {
        refuse(message.status, message.error);
        return;
      }
      const finish_reason = "tool_calls" in message ? "tool_calls" : "stop";
      if (!request.stream) {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({ choices: [{ index: 0, message, finish_reason }] }),
        );
        return;
      }
      res.setHeader("content-type", "text/event-stream");
      for (const choice of [
        { delta: message, finish_reason: null },
        { delta: {}, finish_reason },
      ]) {
        const chunk = { choices: [{ index: 0, ...choice }] };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    });
  };
}

describe("Doctor: recommending passTools", function () {
  this.timeout(20_000);
  let folder = "";
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "doctor-"));
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  async function recommend(
    scripted: Model,
    { args = ["--model", model], env = {} } = {},
  ) {
    const requests: ChatRequest[] = [];
    const server = createServer(serverOf(scripted, requests));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const child = spawn(
        process.execPath,
        [cli, "doctor", "recommend", "--url", url, ...args],
        {
          cwd: folder,
          env: { ...process.env, TOOLBRIDGE_DOCTOR_API_KEY: "", ...env },
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const [code] = await once(child, "close");
      return { code: code as number, stdout, stderr, requests };
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  const cases: [string, Model, string, string][] = [
    [
      "true for a model that only makes native calls",
      { native: nativeCalls, xml: textOnly },
      "10/10, 4/10",
      "Recommended: TOOLBRIDGE_PASS_TOOLS=true",
    ],
    [
      "false for a server that refuses tools",
      { native: refused, xml: xmlCalls },
      "0/10, 10/10",
      "Recommended: TOOLBRIDGE_PASS_TOOLS=false",
    ],
    [
      "false for a server that ignores tools",
      { native: textOnly, xml: xmlCalls },
      "4/10, 10/10",
      "Recommended: TOOLBRIDGE_PASS_TOOLS=false",
    ],
    [
      "true if both work as well",
      { native: nativeCalls, xml: xmlCalls },
      "10/10, 10/10",
      "Recommended: TOOLBRIDGE_PASS_TOOLS=true",
    ],
    [
      "neither for a model that makes no calls",
      { native: textOnly, xml: textOnly },
      "4/10, 4/10",
      "The model made no tool calls with either setting.",
    ],
  ];
  for (const [name, scripted, passed, last] of cases) {
    it(`recommends ${name}`, async () => {
      const { code, stdout, stderr, requests } = await recommend(scripted);
      assert.equal(stderr, "");
      const lines = stdout.trim().split("\n");
      assert.equal(lines.at(-1), last, stdout);
      assert.equal(code, last.startsWith("Recommended") ? 0 : 1);
      const counts = [...stdout.matchAll(/=\w+: (\d+\/\d+) passed/g)];
      assert.equal(counts.map(([, count]) => count).join(", "), passed);
      assert.equal(requests.length, 20);
      assert.equal(requests.filter(({ tools }) => tools).length, 10);
    });
  }

  it("says why a check failed", async () => {
    const { stdout } = await recommend({ native: refused, xml: xmlCalls });
    assert.match(
      stdout,
      /^passTools=true +json\/required +failed: probe was rejected: HTTP 400$/m,
    );
    assert.match(stdout, /^passTools=false +sse\/nested +pass$/m);
  });

  it("uses the API key and the config.json of this folder", async () => {
    await writeFile(
      join(folder, "config.json"),
      JSON.stringify({ tools: { passTools: true } }),
    );
    await writeFile(join(folder, ".env"), "BACKEND_LLM_API_KEY=other\n");
    const scripted = { native: nativeCalls, xml: xmlCalls, key: "secret" };
    const { code, stdout } = await recommend(scripted, {
      env: { TOOLBRIDGE_DOCTOR_API_KEY: "secret", TOOLBRIDGE_API_KEYS: "x" },
      args: [],
    });
    assert.equal(code, 0, stdout);
    assert.match(stdout, /=false: 10\/10 passed/);
  });

  it("stops at a wrong model or a missing key", async () => {
    const scripted = { native: nativeCalls, xml: xmlCalls };
    const wrong = await recommend(scripted, { args: ["--model", "typo"] });
    assert.equal(wrong.code, 2);
    assert.equal(
      wrong.stderr,
      'The server has no model "typo". It lists "scripted".\n',
    );
    assert.equal(wrong.requests.length, 1);
    const missing = await recommend({ ...scripted, key: "secret" });
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /^The server needs an API key \(HTTP 401\)/);
  });

  it("says why ToolBridge doesn't start", async () => {
    await writeFile(join(folder, "config.json"), "{");
    const { code, stdout, stderr } = await recommend({
      native: nativeCalls,
      xml: xmlCalls,
    });
    assert.equal(code, 2);
    assert.equal(stdout, "");
    assert.match(
      stderr,
      /^Could not start ToolBridge to test it\. Invalid JSON in \S+config\.json: .*\n$/,
    );
  });

  it("refuses options that it doesn't use", async () => {
    const { code, stderr } = await recommend(
      { native: nativeCalls, xml: xmlCalls },
      { args: ["--json"] },
    );
    assert.equal(code, 2);
    assert.equal(stderr, "doctor recommend has no --json.\n");
  });
});
