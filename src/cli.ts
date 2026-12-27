#!/usr/bin/env node
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
} from "node:crypto";
import { access, constants, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";

import { runDoctor, type Result } from "./doctor/doctor.js";
import { recommendPassTools } from "./doctor/recommend.js";
import { parseReport, runtimeFields } from "./doctor/report.js";

const usage = `ToolBridge

  toolbridge-proxy start [--host ADDRESS]    Start the proxy
  toolbridge-proxy doctor                    Check how a local inference server handles tool calls

start reads .env and config.json from the current folder. Both are optional.
For a local Ollama, BACKEND_MODE=ollama is enough. For another service, set
BACKEND_LLM_BASE_URL and BACKEND_LLM_API_KEY. PROXY_PORT changes the port, 3100.

Only this computer can connect. To let others in, set TOOLBRIDGE_API_KEYS and
use --host 0.0.0.0, PROXY_HOST, or server.defaultHost in config.json.`;

const doctorUsage = `ToolBridge Doctor

  toolbridge-proxy doctor --url URL [--model ID] [--json] [--out FILE] [--timeout SECONDS]
  toolbridge-proxy doctor --url URL --out FILE --server NAME --version VERSION --quant QUANT
                          --template-hash SHA256 --weights-hash SHA256 --profile DESCRIPTION
  toolbridge-proxy doctor recommend --url URL [--model ID] [--timeout SECONDS]
  toolbridge-proxy doctor keygen --key FILE
  toolbridge-proxy doctor upload --url SITE_URL --key FILE --report FILE

recommend finds the better passTools setting of ToolBridge for a model.

Set TOOLBRIDGE_DOCTOR_API_KEY for an authenticated inference endpoint.
Exit codes: 0 all passed, 1 checks failed, 2 command or setup error.`;

const flags = {
  url: { type: "string" },
  model: { type: "string" },
  json: { type: "boolean" },
  out: { type: "string" },
  timeout: { type: "string" },
  key: { type: "string" },
  report: { type: "string" },
  server: { type: "string" },
  version: { type: "string" },
  quant: { type: "string" },
  "template-hash": { type: "string" },
  "weights-hash": { type: "string" },
  profile: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

function printResult(result: Result) {
  console.log(
    `${result.id.padEnd(25)} ${result.verdict.padEnd(17)} ${result.detail} (${result.ms} ms)`,
  );
}

function readArguments(args: string[]) {
  return parseArgs({ args, options: flags, allowPositionals: true });
}
type Values = ReturnType<typeof readArguments>["values"];

function required(values: Values, field: keyof typeof flags): string {
  const value = values[field];
  if (typeof value !== "string" || !value) {
    throw new Error(`Provide --${field}.`);
  }
  return value;
}

async function keygen(values: Values) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  await writeFile(
    required(values, "key"),
    privateKey.export({ format: "pem", type: "pkcs8" }),
    { mode: 0o600, flag: "wx" },
  );
  console.log(
    publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
  );
}
async function upload(values: Values) {
  const url = new URL("/api/submissions", required(values, "url"));
  if (
    url.protocol !== "https:" &&
    !(
      url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    )
  ) {
    throw new Error("Uploads require HTTPS or a loopback URL.");
  }
  const body = await readFile(required(values, "report"));
  parseReport(JSON.parse(body.toString("utf8")));
  const privateKey = createPrivateKey(await readFile(required(values, "key")));
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Use an Ed25519 key from doctor keygen.");
  }
  const publicKey = createPublicKey(privateKey).export({
    type: "spki",
    format: "der",
  });
  const response = await fetch(url, {
    method: "POST",
    body: new Uint8Array(body),
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: {
      "content-type": "application/json",
      "x-doctor-key": publicKey.toString("base64url"),
      "x-doctor-signature": sign(null, body, privateKey).toString("base64url"),
    },
  });
  if (!response.ok) {
    throw new Error(`Upload rejected with HTTP ${response.status}.`);
  }
  console.log(JSON.stringify(await response.json()));
}

function runtimeMetadata(values: Values) {
  const fields = [
    "server",
    "version",
    "quant",
    "template-hash",
    "weights-hash",
    "profile",
  ] as const;
  if (!fields.some((field) => values[field] !== undefined)) {
    return undefined;
  }
  return runtimeFields({
    server: required(values, "server"),
    version: required(values, "version"),
    quant: required(values, "quant"),
    // PowerShell's Get-FileHash prints capitals.
    templateHash: required(values, "template-hash").toLowerCase(),
    weightsHash: required(values, "weights-hash").toLowerCase(),
    profile: required(values, "profile"),
  });
}

/** Finds out before the run, not after it, that the report can't be saved. */
async function checkWritable(path: string) {
  try {
    const existing = await stat(path).catch(() => undefined);
    if (existing?.isDirectory()) {
      throw new Error("it is a folder");
    }
    await access(existing ? path : dirname(path), constants.W_OK);
  } catch (error) {
    throw new Error(`Cannot write ${path}: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

function timeoutMs(value: string | undefined): number {
  const timeout = Number(value ?? "45") * 1000;
  if (!Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 300_000) {
    throw new Error("Timeout must be 1–300 seconds.");
  }
  return timeout;
}

async function diagnose(values: Values) {
  const key = process.env["TOOLBRIDGE_DOCTOR_API_KEY"];
  const runtime = runtimeMetadata(values);
  const url = required(values, "url");
  const timeout = timeoutMs(values.timeout);
  if (values.out) {
    await checkWritable(values.out);
  }
  const run = await runDoctor({
    url,
    timeout,
    ...(values.model ? { model: values.model } : {}),
    ...(key ? { key } : {}),
    ...(values.json ? {} : { onResult: printResult }),
  });
  const { results, ...details } = run;
  const report = runtime ? { ...details, runtime, results } : run;
  const serialized = JSON.stringify(report, null, 2) + "\n";
  const count = run.results.filter(
    (result) => result.verdict === "pass",
  ).length;
  if (values.json) {
    process.stdout.write(serialized);
  } else {
    console.log(
      `\n${count}/${run.results.length} passed · ${JSON.stringify(run.model)}`,
    );
  }
  if (values.out) {
    await writeFile(values.out, serialized);
  }
  if (count !== run.results.length) {
    process.exitCode = 1;
  }
}

async function recommend(values: Values) {
  const { url: _url, model, timeout, ...others } = values;
  const [unused] = Object.keys(others);
  if (unused) {
    throw new Error(`doctor recommend has no --${unused}.`);
  }
  const key = process.env["TOOLBRIDGE_DOCTOR_API_KEY"];
  const result = await recommendPassTools({
    url: required(values, "url"),
    timeout: timeoutMs(timeout),
    ...(model ? { model } : {}),
    ...(key ? { key } : {}),
    onCheck: ({ id, passTools, passed, detail }) =>
      console.log(
        `passTools=${passTools}`.padEnd(17) +
          id.padEnd(18) +
          (passed ? "pass" : `failed: ${detail}`),
      ),
  });
  console.log(`\n${JSON.stringify(result.model)}`);
  for (const passTools of [true, false]) {
    const checks = result.checks.filter(
      (check) => check.passTools === passTools,
    );
    const passed = checks.filter((check) => check.passed).length;
    console.log(`passTools=${passTools}: ${passed}/${checks.length} passed`);
  }
  if (result.passTools === undefined) {
    console.log("The model made no tool calls with either setting.");
    process.exitCode = 1;
    return;
  }
  console.log(`Recommended: TOOLBRIDGE_PASS_TOOLS=${result.passTools}`);
}

async function start(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      host: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  // Like the --no-deprecation of npm start.
  Object.assign(process, { noDeprecation: true });
  if (values.host !== undefined) {
    if (!values.host.trim()) {
      throw new Error("--host needs an address, such as 127.0.0.1.");
    }
    process.env["PROXY_HOST"] = values.host.trim();
  }
  await import("./index.js");
}

async function doctor(args: string[]) {
  const { values, positionals } = readArguments(args);
  if (values.help || !args.length) {
    console.log(doctorUsage);
    return;
  }
  if (positionals.length > 1) {
    throw new Error("Unexpected positional argument.");
  }
  switch (positionals[0]) {
    case "keygen":
      return keygen(values);
    case "upload":
      return upload(values);
    case "recommend":
      return recommend(values);
    case undefined:
      return diagnose(values);
    default:
      throw new Error("Unknown doctor subcommand.");
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if ([undefined, "--help", "-h"].includes(command)) {
    console.log(usage);
    return;
  }
  if (command === "start") {
    return start(args);
  }
  if (command === "doctor") {
    return doctor(args);
  }
  throw new Error("Unknown command. Run toolbridge-proxy --help.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "ToolBridge failed");
  process.exitCode = 2;
});
