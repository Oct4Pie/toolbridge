import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runDoctor } from "../../../doctor/doctor.js";
import { parseReport, type MatrixReport } from "../../../doctor/report.js";

const cli = fileURLToPath(new URL("../../../cli.js", import.meta.url));
const model = "qwen3:typo";

interface Answer {
  status: number;
  body: string;
}

/** Counts the checks a server gets. Without `models`, it doesn't list any. */
async function withServer(
  { models, answer }: { models?: string[]; answer: Answer },
  run: (url: string, checks: () => number) => Promise<void>,
) {
  let checks = 0;
  const listener: RequestListener = (req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url !== "/v1/models") {
        checks += 1;
        res.writeHead(answer.status).end(answer.body);
      } else if (models) {
        res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
      } else {
        res.writeHead(404).end("404 page not found");
      }
    });
  };
  const server = createServer(listener).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${port}`, () => checks);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

async function doctor(...args: string[]) {
  const env = { ...process.env };
  delete env["TOOLBRIDGE_DOCTOR_API_KEY"];
  const child = spawn(process.execPath, [cli, "doctor", ...args], { env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const [code] = await once(child, "close");
  return { code: code as number, stdout, stderr };
}

const empty = {
  status: 200,
  body: '{"choices":[{"message":{"content":""},"finish_reason":"stop"}]}',
};

describe("Doctor: a wrong model, key or URL", () => {
  for (const [server, status, error] of [
    [
      "Ollama",
      404,
      { message: `model '${model}' not found`, type: "not_found_error" },
    ],
    ["vLLM", 404, { message: `The model \`${model}\` does not exist.` }],
    ["Anthropic", 404, { type: "not_found_error", message: `model: ${model}` }],
    [
      "a gateway",
      400,
      { message: `Invalid model name passed in model=${model}. Call /models` },
    ],
  ] as const) {
    it(`stops at the first check if ${server} doesn't have the model`, async () => {
      const answer = { status, body: JSON.stringify({ error }) };
      await withServer({ models: ["a", "b"], answer }, async (url, checks) => {
        await assert.rejects(runDoctor({ url, model }), {
          message: `The server has no model "${model}". It lists "a", "b".`,
        });
        assert.equal(checks(), 1);
      });
    });
  }

  it("says so if the server doesn't list its models either", async () => {
    const body = `{"error":"model '${model}' not found"}`;
    await withServer({ answer: { status: 404, body } }, async (url) => {
      await assert.rejects(runDoctor({ url, model }), {
        message: `The server has no model "${model}".`,
      });
    });
  });

  for (const [label, answer, models] of [
    ["a missing endpoint", { status: 404, body: "404 page not found" }, []],
    [
      "a model without tools",
      { status: 400, body: `"${model} does not support tools"` },
      [model],
    ],
    [
      "a refusal that names a model the server lists",
      { status: 400, body: `"tool parser of ${model} not found"` },
      [model],
    ],
    [
      "a longer name that contains the model's",
      { status: 404, body: `"${model}-files not found"` },
      [],
    ],
  ] as const) {
    it(`still runs every check after ${label}`, async () => {
      await withServer({ models: [...models], answer }, async (url) => {
        const { results } = await runDoctor({
          url,
          model,
          protocols: ["chat"],
        });
        assert.equal(results.length, 10);
      });
    });
  }

  it("asks for the API key if the server refuses the first check", async () => {
    await withServer({ answer: { status: 401, body: "" } }, async (url) => {
      await assert.rejects(runDoctor({ url, model }), {
        message:
          "The server needs an API key (HTTP 401). Set TOOLBRIDGE_DOCTOR_API_KEY.",
      });
      await assert.rejects(runDoctor({ url, model, key: "wrong" }), {
        message:
          "The server refused the key in TOOLBRIDGE_DOCTOR_API_KEY (HTTP 401).",
      });
    });
  });

  it("reports an unreachable server once and exits with 2", async () => {
    let closed = "";
    await withServer({ answer: empty }, async (url) => {
      closed = url;
    });
    const { code, stdout, stderr } = await doctor(
      "--url",
      closed,
      "--model",
      model,
    );
    assert.equal(code, 2);
    assert.equal(stdout, "");
    assert.match(stderr, /^Could not reach http:\S+: .*ECONNREFUSED.*\n$/);
  });

  it("reports a server that never answers once", async () => {
    const server = createServer(() => {}).listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const { port } = server.address() as AddressInfo;
      const url = `http://127.0.0.1:${port}`;
      await assert.rejects(runDoctor({ url, model, timeout: 100 }), {
        message: `${url} did not answer within 0.1 seconds. Check --url, or raise --timeout.`,
      });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("Doctor: reading a report", () => {
  const file = "../../../../../data/doctor";
  let report: MatrixReport;
  before(async () => {
    const folder = fileURLToPath(new URL(file, import.meta.url));
    const [name = ""] = await readdir(folder);
    report = JSON.parse(await readFile(join(folder, name), "utf8"));
  });

  it("refuses what the matrix database can't store", () => {
    const half = "\ud83d";
    const [first, ...others] = report.results;
    for (const change of [
      { model: half },
      { model: `ok ${half} ok` },
      { model: "\ude80" },
      { runtime: { ...report.runtime, version: half } },
      { results: [{ ...first, detail: half }, ...others] },
      { startedAt: "0000-01-01T00:00:00.000Z" },
    ]) {
      const changed = JSON.parse(JSON.stringify({ ...report, ...change }));
      assert.throws(() => parseReport(changed), JSON.stringify(change));
    }
  });

  it("accepts emoji and early dates", () => {
    for (const change of [
      { model: "\ud83d\ude80 model" },
      { startedAt: "0001-01-01T00:00:00.000Z" },
    ]) {
      assert.deepEqual(parseReport({ ...report, ...change }), {
        ...report,
        ...change,
      });
    }
  });
});

describe("Doctor: saving the report", () => {
  const digest = "A1".repeat(32);
  const metadata = (hash: string) => [
    ...["--server", "s", "--version", "1", "--quant", "q", "--profile", "p"],
    ...["--template-hash", hash, "--weights-hash", hash],
  ];
  let folder = "";
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "doctor-"));
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  it("accepts a digest in capitals", async () => {
    const out = join(folder, "report.json");
    await withServer({ answer: empty }, async (url) => {
      const args = ["--url", url, "--model", model, "--out", out];
      const { code, stderr } = await doctor(...args, ...metadata(digest));
      assert.equal(stderr, "");
      assert.equal(code, 1);
    });
    const saved = JSON.parse(await readFile(out, "utf8"));
    assert.deepEqual(parseReport(saved), saved);
    assert.equal(saved.runtime.templateHash, digest.toLowerCase());
    assert.equal(saved.runtime.weightsHash, digest.toLowerCase());
  });

  it("refuses wrong metadata or an unusable path before the first check", async () => {
    const existing = join(folder, "old.json");
    await writeFile(existing, "kept");
    const missing = join(folder, "missing", "report.json");
    await withServer({ answer: empty }, async (url, checks) => {
      for (const [args, message] of [
        [metadata("abc"), /^Invalid templateHash: use the 64 hex digits/],
        [
          [...metadata(digest), "--server", "s".repeat(33)],
          /^Invalid server: use 1–32 characters/,
        ],
        [["--out", missing], /^Cannot write .*missing.*ENOENT/],
        [["--out", folder], /^Cannot write .*: it is a folder/],
      ] as const) {
        const common = ["--url", url, "--model", model];
        const { code, stdout, stderr } = await doctor(...common, ...args);
        assert.match(stderr, message);
        assert.equal(stdout, "");
        assert.equal(code, 2);
      }
      assert.equal(checks(), 0);
    });
    assert.deepEqual(await readdir(folder), ["old.json"]);
  });

  it("keeps the old report if the run stops early", async () => {
    const out = join(folder, "old.json");
    await writeFile(out, "kept");
    const answer = { status: 401, body: "" };
    await withServer({ answer }, async (url) => {
      const args = ["--url", url, "--model", model, "--out", out];
      assert.equal((await doctor(...args)).code, 2);
    });
    assert.equal(await readFile(out, "utf8"), "kept");
  });
});
