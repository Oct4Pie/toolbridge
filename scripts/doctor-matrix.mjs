import { createHash } from "node:crypto";
import { spawn, execFile as exec } from "node:child_process";
import { once } from "node:events";
import { createReadStream, openSync, closeSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile, rename } from "node:fs/promises";
import { createServer } from "node:net";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { runDoctor } from "../dist/src/doctor/doctor.js";
import { digest, parseReport } from "../dist/src/doctor/report.js";

const execFile = promisify(exec);
const root = resolve(".doctor");
const vllmOnly = process.argv.includes("--vllm");
const acceleration = process.env.DOCTOR_ACCELERATION ?? "metal";
if (!["metal", "cpu"].includes(acceleration)) {
  throw new Error("DOCTOR_ACCELERATION must be metal or cpu");
}
const cpuOnly = acceleration === "cpu";
if (cpuOnly && vllmOnly) {
  throw new Error("The vLLM configuration uses the Metal plugin");
}
const results = resolve(process.env.DOCTOR_OUTPUT ?? ".doctor/results");
const hardware = `${cpus()[0].model}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GiB, ${platform()} ${release()} ${arch()}`;
const profile =
  hardware + (cpuOnly ? ", CPU only, ctx 4096" : ", Metal enabled, ctx 4096");
const releases = {
  ollama: (process.env.DOCTOR_OLLAMA_VERSIONS ?? "v0.32.1 v0.32.5")
    .split(/\s+/)
    .filter(Boolean),
  llama: (process.env.DOCTOR_LLAMA_VERSIONS ?? "b11600 b11669")
    .split(/\s+/)
    .filter(Boolean),
};
const active = new Set();
const pending = new Set();

function killGroup(child, signal) {
  if (!child.pid) {
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") {
      throw error;
    }
  }
}
async function stop(child) {
  if (!active.delete(child)) {
    return;
  }
  pending.add(child);
  try {
    killGroup(child, "SIGTERM");
    if (child.exitCode === null && child.signalCode === null) {
      await Promise.race([once(child, "exit"), delay(2500)]);
    }
  } finally {
    killGroup(child, "SIGKILL");
    pending.delete(child);
  }
}
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, async () => {
    for (const child of pending) {
      killGroup(child, "SIGKILL");
    }
    await Promise.all([...active].map(stop));
    process.exit(signal === "SIGINT" ? 130 : 143);
  });
}

async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await promisify(socket.close.bind(socket))();
  return port;
}

async function json(url, options) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(5_000),
    ...options,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`${url} returned HTTP ${response.status}`);
  }
  return response.json();
}

async function start(bin, args, env, url, readyPath, log) {
  const fd = openSync(log, "w");
  let child;
  try {
    child = spawn(bin, args, {
      env,
      stdio: ["ignore", fd, fd],
      detached: true,
    });
  } finally {
    closeSync(fd);
  }
  active.add(child);
  let error;
  child.on("error", (value) => {
    error = value;
  });
  for (let i = 0; i < 240; i++) {
    if (error || child.exitCode !== null || child.signalCode !== null) {
      break;
    }
    try {
      await json(url + readyPath);
      return child;
    } catch {
      await delay(250);
    }
  }
  await stop(child);
  throw new Error(`Server failed to start: ${log}`, { cause: error });
}

async function measure(url, model, runtime, tag, digestModel, rawTemplate) {
  if (typeof rawTemplate !== "string" || !rawTemplate.trim()) {
    throw new Error(`No reported chat template for ${runtime.server} ${model}`);
  }
  const report = await runDoctor({
    url,
    model,
    timeout: cpuOnly ? 60_000 : 25_000,
  });
  const transport = report.results.find((result) =>
    result.detail.startsWith("request failed"),
  );
  if (transport) {
    throw new Error(
      `${runtime.server} ${tag} ${model}: ${transport.id} ${transport.detail}; report was discarded`,
    );
  }
  const run = parseReport({
    ...report,
    model: digestModel.name,
    runtime: {
      profile,
      quant: "Q4_K_M",
      ...runtime,
      weightsHash: digestModel.hash,
      templateHash: digest(rawTemplate),
    },
  });
  const file = resolve(
    results,
    `${runtime.server}-${tag}-${digestModel.name}.json`,
  );
  await writeFile(file + ".tmp", JSON.stringify(run, null, 2) + "\n");
  await rename(file + ".tmp", file);
  console.log(
    `${runtime.server} ${tag} ${digestModel.name}: ${report.results.filter((item) => item.verdict === "pass").length}/${report.results.length} passed`,
  );
}

await mkdir(results, { recursive: true });
await mkdir(resolve(root, "logs"), { recursive: true });
async function modelHash(file) {
  const sha = createHash("sha256");
  for await (const chunk of createReadStream(file)) {
    sha.update(chunk);
  }
  return sha.digest("hex");
}

async function runVllm() {
  const bin = process.env.DOCTOR_VLLM_BIN ?? "vllm";
  const dir = resolve(root, "vllm");
  const model = resolve(dir, "model");
  const port = await freePort();
  const host = "127.0.0.1";
  const url = `http://${host}:${port}`;
  const env = {
    PATH: process.env.PATH,
    HOME: resolve(dir, "home"),
    TMPDIR: process.env.TMPDIR,
    HF_HOME: resolve(dir, "hf"),
    HF_HUB_OFFLINE: "1",
    VLLM_NO_USAGE_STATS: "1",
    DO_NOT_TRACK: "1",
  };
  await mkdir(env.HOME, { recursive: true });
  const version = (
    await execFile(bin, ["--version"], { env, timeout: 30_000 })
  ).stdout.trim();
  if (!/^\d+\.\d+\.\d+(?:\+[a-z0-9]+)?$/.test(version)) {
    throw new Error("Could not determine vLLM version");
  }
  const template = JSON.parse(
    await readFile(resolve(model, "tokenizer_config.json"), "utf8"),
  ).chat_template;
  const templateFile = resolve(dir, "chat.jinja");
  await writeFile(templateFile, template);
  const name = "qwen2.5-0.5b-instruct";
  const hash = await modelHash(resolve(model, "model.safetensors"));
  const log = resolve(root, "logs", `vllm-${version}.log`);
  const flags = [
    "serve",
    model,
    "--served-model-name",
    name,
    "--host",
    host,
    "--port",
    String(port),
    "--max-model-len",
    "4096",
    "--max-num-seqs",
    "1",
    "--gpu-memory-utilization",
    "0.10",
    "--enable-auto-tool-choice",
    "--tool-call-parser",
    "hermes",
    "--chat-template",
    templateFile,
  ];
  const child = await start(bin, flags, env, url, "/v1/models", log);
  try {
    const logs = await readFile(log, "utf8");
    if (!logs.includes("Metal memory:")) {
      throw new Error(
        "vLLM did not report Metal acceleration. Use the vLLM Metal build.",
      );
    }
    await measure(
      url,
      name,
      {
        server: "vllm-metal",
        version,
        quant: "MLX 4-bit",
        profile: hardware + ", Metal plugin, ctx 4096, Hermes parser",
      },
      version,
      { name, hash },
      template,
    );
  } finally {
    await stop(child);
  }
}

const models = vllmOnly
  ? []
  : await Promise.all(
      ["0.5", "1.5", "3"].map(async (size) => {
        const name = `qwen2.5-${size}b-instruct`;
        const file = resolve(root, "models", name + "-q4_k_m.gguf");
        return { name, file, hash: await modelHash(file) };
      }),
    );
if (vllmOnly) {
  await runVllm();
}

for (const tag of vllmOnly ? [] : releases.ollama) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error(`Unsupported Ollama tag: ${tag}`);
  }
  const bin = resolve(root, "releases", "ollama-" + tag, "ollama");
  const port = await freePort();
  const host = `127.0.0.1:${port}`;
  const url = "http://" + host;
  const env = {
    PATH: process.env.PATH,
    HOME: resolve(root, "ollama-home"),
    TMPDIR: process.env.TMPDIR,
    OLLAMA_HOST: host,
    OLLAMA_MODELS: resolve(root, "ollama-models"),
    OLLAMA_NO_CLOUD: "1",
    OLLAMA_NUM_PARALLEL: "1",
    OLLAMA_CONTEXT_LENGTH: "4096",
    OLLAMA_KEEP_ALIVE: "5m",
    OLLAMA_MAX_LOADED_MODELS: "1",
  };
  const child = await start(
    bin,
    ["serve"],
    env,
    url,
    "/api/version",
    resolve(root, "logs", `ollama-${tag}.log`),
  );
  try {
    const { version } = await json(url + "/api/version");
    if (tag !== "v" + version) {
      throw new Error(`Expected Ollama ${tag}, got ${version}`);
    }
    for (const model of models) {
      const alias = "doctor-" + model.name;
      const modelfile = resolve(root, "Modelfile");
      const layers = cpuOnly ? "PARAMETER num_gpu 0\n" : "";
      await writeFile(
        modelfile,
        `FROM ./models/${model.file.split("/").at(-1)}\nPARAMETER num_ctx 4096\n${layers}`,
      );
      await execFile(bin, ["create", alias, "-f", modelfile], {
        env,
        timeout: 120_000,
      });
      const details = await json(url + "/api/show", {
        method: "POST",
        body: JSON.stringify({ model: alias }),
      });
      await measure(
        url,
        alias,
        { server: "ollama", version },
        tag,
        model,
        details.template,
      );
    }
  } finally {
    await stop(child);
  }
}

for (const tag of vllmOnly ? [] : releases.llama) {
  if (!/^b\d+$/.test(tag)) {
    throw new Error(`Unsupported llama.cpp tag: ${tag}`);
  }
  const dir = resolve(root, "releases", "llama-" + tag);
  const entry = (await readdir(dir)).find((name) => name === "llama-" + tag);
  if (!entry) {
    throw new Error(`Could not find llama server for ${tag}`);
  }
  const bin = resolve(dir, entry, "llama-server");
  const { stderr, stdout } = await execFile(bin, ["--version"]);
  if (!(stderr + stdout).includes(`build ${tag.slice(1)},`)) {
    throw new Error(`Unexpected llama.cpp build for ${tag}`);
  }
  for (const model of models) {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const args = [
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--model",
      model.file,
      "--alias",
      model.name,
      "--jinja",
      "--n-gpu-layers",
      cpuOnly ? "0" : "99",
      "--ctx-size",
      "4096",
      "--parallel",
      "1",
    ];
    const child = await start(
      bin,
      args,
      process.env,
      url,
      "/health",
      resolve(root, "logs", `llama-${tag}-${model.name}.log`),
    );
    try {
      const props = await json(url + "/props");
      await measure(
        url,
        model.name,
        { server: "llama.cpp", version: tag },
        tag,
        model,
        props.chat_template,
      );
    } finally {
      await stop(child);
    }
  }
}
