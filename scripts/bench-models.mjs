// Measures how well models call tools through ToolBridge: native, and as XML or JSON text.
// OPENROUTER_API_KEY=... node scripts/bench-models.mjs --out results.jsonl --rounds 5 model...
// A model that starts with "ollama/" runs on the local Ollama.
// --replay results.jsonl reads the replies of an earlier run again, without any model.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values, positionals: models } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string", default: "bench.jsonl" },
    rounds: { type: "string", default: "5" },
    limit: { type: "string", default: "900" },
    lanes: { type: "string", default: "2" },
    replay: { type: "string" },
    dist: { type: "string", default: "dist" },
    formats: { type: "string", default: "native,xml,json" },
    checks: { type: "string" },
  },
});
const dist = new URL(`../${values.dist}/src/`, import.meta.url);
const { decode } = await import(new URL("doctor/wire.js", dist));
const key = process.env.OPENROUTER_API_KEY ?? "none";
const timeout = 600_000;
/** OpenRouter allows 20 requests a minute to free models. */
const pace = 3250;

const text = { type: "string" };
const tool = (name, description, properties, required) => ({
  type: "function",
  function: {
    name,
    description,
    parameters: { type: "object", properties, required },
  },
});
const tools = [
  tool("read_file", "Read a file", { path: text }, ["path"]),
  tool(
    "write_file",
    "Create or replace a file",
    { path: text, content: text },
    ["path", "content"],
  ),
  tool(
    "edit_file",
    "Edit lines of a file",
    {
      path: text,
      edits: {
        type: "array",
        description: "Edits, in order",
        items: {
          type: "object",
          properties: { line: { type: "integer" }, text },
          required: ["line", "text"],
        },
      },
      options: {
        type: "object",
        properties: {
          dry_run: { type: "boolean" },
          tags: { type: "array", items: text },
        },
      },
    },
    ["path", "edits"],
  ),
  tool("run_command", "Run a shell command", { command: text }, ["command"]),
  tool("search_code", "Search the project", { query: text, path: text }, [
    "query",
  ]),
  tool("get_weather", "Current weather for one city", { city: text }, ["city"]),
  tool("get_time", "Current local time in one city", { city: text }, ["city"]),
];

const component = `import { useState } from "react";

export function Search({ onFind }: { onFind: (q: string) => void }) {
  const [q, setQ] = useState<string>("");
  const ready = q.length > 2 && !q.includes("\\n");
  return (
    <form onSubmit={() => ready && onFind(\`"\${q}"\`)}>
      <input value={q} onChange={(e) => setQ(e.target.value)} />
      <button disabled={!ready}>Find &amp; open</button>
    </form>
  );
}`;

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const user = (content) => [{ role: "user", content }];
const cityCalls = (wanted) => (calls) => {
  const left = [...calls];
  let found = 0;
  for (const [name, city] of wanted) {
    const at = left.findIndex(
      (call) => call.name === name && String(call.args?.city).startsWith(city),
    );
    if (at >= 0) {
      left.splice(at, 1);
      found += 1;
    }
  }
  if (found === wanted.length && !left.length) {
    return "";
  }
  return `${found}/${wanted.length} calls${left.length ? `, ${left.length} extra` : ""}`;
};
const fileCall = (name, check) => (calls) => {
  if (calls.length !== 1 || calls[0].name !== name) {
    return calls.length ? `called ${calls.map((c) => c.name)}` : "no call";
  }
  return check(calls[0].args) ? "" : "wrong arguments";
};
const isComponent = (args) =>
  args?.path === "src/Search.tsx" && String(args.content).trim() === component;
const hasEdits = (args) =>
  same(
    args.edits?.map?.((e) => [e.line, e.text?.trim?.()]),
    [
      [3, "if (a < b && c) {"],
      [9, 'return "ok";'],
    ],
  );
/** Each of these calls once, in any order, and nothing else. */
const allOf = (wanted) => (calls) => {
  const missing = wanted.filter(
    ([name, fits]) => !calls.some((c) => c.name === name && fits(c.args)),
  );
  return missing.length || calls.length !== wanted.length
    ? `${wanted.length - missing.length}/${wanted.length} right, ${calls.length} calls`
    : "";
};
const history = [
  ...user("What's the weather in Oslo and in Rome?"),
  {
    role: "assistant",
    content: null,
    tool_calls: ["Oslo", "Rome"].map((city) => ({
      id: `call_${city}`,
      type: "function",
      function: { name: "get_weather", arguments: JSON.stringify({ city }) },
    })),
  },
  { role: "tool", tool_call_id: "call_Oslo", content: '{"temp_c":4}' },
  { role: "tool", tool_call_id: "call_Rome", content: '{"temp_c":17}' },
];
const answer = (pattern) => (calls, said) => {
  if (calls.length) {
    return "called a tool";
  }
  if (/toolbridge|<tool_/i.test(said)) {
    return "tool text in the answer";
  }
  return pattern.test(said) ? "" : said.trim() ? "wrong answer" : "no answer";
};

const checks = {
  one: {
    messages: user("What's the weather in Oslo right now?"),
    judge: cityCalls([["get_weather", "Oslo"]]),
  },
  parallel: {
    messages: user(
      "What's the weather in Oslo, Rome and Lima right now? Check all three.",
    ),
    judge: cityCalls(["Oslo", "Rome", "Lima"].map((c) => ["get_weather", c])),
  },
  mixed: {
    messages: user("What's the weather in Oslo, and what time is it in Lima?"),
    judge: cityCalls([
      ["get_weather", "Oslo"],
      ["get_time", "Lima"],
    ]),
  },
  nested: {
    messages: user(
      'Without reading it first, edit src/app.ts as a dry run, tagged "fix" and "ui": line 3 becomes `if (a < b && c) {` and line 9 becomes `return "ok";`.',
    ),
    judge: fileCall(
      "edit_file",
      (args) =>
        args?.path === "src/app.ts" &&
        hasEdits(args) &&
        args.options?.dry_run === true &&
        same(args.options.tags, ["fix", "ui"]),
    ),
  },
  code: {
    messages: user(
      `Create src/Search.tsx now, without checking anything first, with exactly this content:\n\n\`\`\`tsx\n${component}\n\`\`\``,
    ),
    judge: fileCall("write_file", isComponent),
  },
  many: {
    messages: user(
      `Do all of this in one go, without reading or checking anything first:
1. Create src/Search.tsx with exactly this content:

\`\`\`tsx
${component}
\`\`\`

2. Create src/index.ts with exactly this content:

\`\`\`ts
export { Search } from "./Search";
\`\`\`

3. In src/app.ts, line 3 becomes \`if (a < b && c) {\` and line 9 becomes \`return "ok";\`.
4. Run \`npm test && echo "done"\`.
5. Get the weather in Oslo.`,
    ),
    judge: allOf([
      ["write_file", isComponent],
      [
        "write_file",
        (args) =>
          args?.path === "src/index.ts" &&
          String(args.content).trim() === 'export { Search } from "./Search";',
      ],
      ["edit_file", (args) => args?.path === "src/app.ts" && hasEdits(args)],
      ["run_command", (args) => args?.command === 'npm test && echo "done"'],
      ["get_weather", (args) => String(args?.city).startsWith("Oslo")],
    ]),
  },
  text: {
    messages: user("In one sentence, what does HTTP status 404 mean?"),
    judge: answer(/not|find|found|exist/i),
  },
  results: { messages: history, judge: answer(/4[\s\S]*17|17[\s\S]*4/) },
};

const keyOf = ({ model, check, format, round }) =>
  [model, check, format, round].join();
/** What an earlier run already has in the same file. */
const done = new Set(
  (existsSync(values.out) ? readFileSync(values.out, "utf8") : "")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((result) => !result.provider)
    .map(keyOf),
);

const records = new Map();
const saved = new Map();
let sent = 0;

/** Passes requests on to the backend and keeps what it really answered. */
async function recorder(base) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    const [model, id] = String(body.model).split("@@");
    const record = { status: 0, raw: "", ms: 0 };
    let finish;
    record.done = new Promise((resolve) => (finish = resolve));
    records.set(id, record);
    const started = performance.now();
    if (saved.has(id)) {
      record.status = 200;
      record.raw = saved.get(id);
      const type = record.raw.startsWith("{")
        ? "application/json"
        : "text/event-stream";
      res.writeHead(200, { "content-type": type }).end(record.raw);
      finish();
      return;
    }
    sent += 1;
    try {
      const reply = await fetch(base + req.url, {
        method: req.method,
        headers: {
          "content-type": "application/json",
          authorization: req.headers.authorization ?? "",
        },
        body: JSON.stringify({ ...body, model }),
        signal: AbortSignal.timeout(timeout),
      });
      record.status = reply.status;
      res.writeHead(reply.status, {
        "content-type": reply.headers.get("content-type") ?? "application/json",
      });
      const decoder = new TextDecoder();
      for await (const chunk of reply.body) {
        record.first ??= performance.now() - started;
        record.raw += decoder.decode(chunk, { stream: true });
        res.write(chunk);
      }
      res.end();
    } catch (error) {
      record.raw += `\n[${error.name}]`;
      record.failed = error.name;
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(504).end("{}");
      }
    }
    record.ms = performance.now() - started;
    finish();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

const children = [];
async function toolBridge(mode, backend, port) {
  const child = spawn(process.execPath, [new URL("index.js", dist).pathname], {
    stdio: "ignore",
    env: {
      PATH: process.env.PATH,
      DOTENV_CONFIG_PATH: "/dev/null",
      BACKEND_MODE: mode,
      BACKEND_LLM_BASE_URL: await recorder(backend),
      BACKEND_LLM_API_KEY: mode === "openai" ? key : "none",
      PROXY_HOST: "127.0.0.1",
      PROXY_PORT: String(port),
    },
  });
  children.push(child);
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i += 1) {
    if ((await fetch(`${url}/healthz`).catch(() => {}))?.ok) {
      return url;
    }
    await sleep(100);
  }
  throw new Error(`ToolBridge for ${mode} did not start`);
}

const parsed = (call) => {
  try {
    return { name: call.name, args: JSON.parse(call.args) };
  } catch {
    return { name: call.name, args: undefined };
  }
};

let free = 0;
async function turn() {
  const at = Math.max(Date.now(), free);
  free = at + pace;
  await sleep(at - Date.now());
}

let next = 0;
async function attempt(url, { model, check, format, stream, raw }) {
  const id = String((next += 1));
  if (raw !== undefined) {
    saved.set(id, raw);
  }
  const started = performance.now();
  const result = { provider: "", why: "", calls: [], said: "", stop: "" };
  try {
    // fetch would give up after five minutes.
    const sent = request(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-toolbridge-pass-tools": String(format === "native"),
        "x-toolbridge-tool-format": format,
      },
      signal: AbortSignal.timeout(timeout + 5000),
    });
    sent.end(
      JSON.stringify({
        model: `${model}@@${id}`,
        messages: checks[check].messages,
        tools,
        stream,
        max_tokens: 10_000,
      }),
    );
    const [reply] = await once(sent, "response");
    const body = (await reply.setEncoding("utf8").toArray()).join("");
    if (reply.statusCode === 200) {
      const seen = decode("chat", stream, body);
      result.calls = seen.calls.map(parsed);
      result.said = seen.text;
      result.stop = seen.stop;
      result.why = checks[check].judge(result.calls, seen.text);
    } else {
      result.why = `HTTP ${reply.statusCode}`;
    }
  } catch (error) {
    result.why = error.name;
  }
  const total = performance.now() - started;
  await records.get(id)?.done;
  const record = records.get(id) ?? { status: 0, raw: "", ms: 0 };
  records.delete(id);
  const failure = /"error":\s*\{|"finish_reason":\s*"error"/.test(record.raw)
    ? (/"code":\s*"?(\w+)/.exec(record.raw)?.[1] ?? "error")
    : "";
  if (record.status !== 200 || record.failed || failure) {
    result.provider = record.failed ?? (failure || `HTTP ${record.status}`);
  }
  return {
    ...result,
    ms: Math.round(record.ms),
    first: Math.round(record.first ?? 0),
    added: Math.round(total - record.ms),
    raw: record.raw.replace(/user_[A-Za-z0-9]+/g, "user"),
  };
}

async function run(url, model, name, hosted) {
  const jobs = [];
  for (let round = 1; round <= Number(values.rounds); round += 1) {
    for (const check of values.checks?.split(",") ?? Object.keys(checks)) {
      for (const format of values.formats.split(",")) {
        if (!done.has(keyOf({ model: name, check, format, round }))) {
          jobs.push({
            model,
            check,
            format,
            stream: round % 2 === 1,
            round,
          });
        }
      }
    }
  }
  let down = 0;
  const lane = async () => {
    while (jobs.length && down < 6 && sent < Number(values.limit)) {
      const job = jobs.shift();
      let result;
      let tries = 0;
      do {
        if (tries) {
          await sleep(tries * 10_000);
        }
        tries += 1;
        if (hosted) {
          await turn();
        }
        result = await attempt(url, job);
      } while (
        /^(429|5\d\d|HTTP 5\d\d|error)$/.test(result.provider) &&
        tries < 3
      );
      down = result.provider ? down + 1 : 0;
      appendFileSync(
        values.out,
        `${JSON.stringify({ ...job, model: name, tries, at: new Date().toISOString(), ...result })}\n`,
      );
    }
  };
  await Promise.all(
    Array.from({ length: hosted ? Number(values.lanes) : 1 }, lane),
  );
  console.log(
    `${new Date().toISOString().slice(11, 19)} ${name}: ${jobs.length ? `stopped, ${jobs.length} left` : "done"} (${sent} requests so far)`,
  );
}

async function replay(rows) {
  const names = { openai: rows.filter((r) => !r.model.startsWith("ollama/")) };
  names.ollama = rows.filter((r) => r.model.startsWith("ollama/"));
  for (const [i, mode] of ["openai", "ollama"].entries()) {
    const url = await toolBridge(mode, "", 4891 + i);
    for (const row of names[mode]) {
      const { ms, first } = row;
      const result = await attempt(url, row);
      appendFileSync(
        values.out,
        `${JSON.stringify({ ...row, ...result, ms, first })}\n`,
      );
    }
  }
}

try {
  if (values.replay) {
    const lines = readFileSync(values.replay, "utf8").split("\n");
    const rows = lines.filter(Boolean).map((line) => JSON.parse(line));
    await replay(rows.filter((row) => !row.provider));
  }
  const local = models.filter((m) => m.startsWith("ollama/"));
  const hosted = models.filter((m) => !m.startsWith("ollama/"));
  const [router, ollama] = await Promise.all([
    hosted.length && toolBridge("openai", "https://openrouter.ai/api", 4881),
    local.length && toolBridge("ollama", "http://127.0.0.1:11434", 4882),
  ]);
  await Promise.all([
    ...hosted.map((m) => run(router, m, m, true)),
    ...local.map((m) => run(ollama, m.slice(7), m, false)),
  ]);
} finally {
  children.forEach((child) => child.kill());
}
process.exit(0);
