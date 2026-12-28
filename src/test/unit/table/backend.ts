import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { stopProcess } from "../../utils/stopProcess.js";

import type { AddressInfo } from "node:net";

export type BackendMode = "openai" | "ollama";

export interface Call {
  name: string;
  arguments: Record<string, unknown>;
}

/** What the model answers. */
export interface Reply {
  text?: string;
  /** Only Ollama has a field for it. */
  thinking?: string;
  calls?: Call[];
  /** How it writes this when it gets no tools, only the prompt about them. */
  written?: string;
  /** Whether the reply reached the token limit. */
  cutOff?: boolean;
}

export interface ChatRequest {
  model: string;
  stream?: boolean;
  tools?: unknown[];
  messages?: Array<Record<string, any>>;
}

export const USAGE = { input: 21, output: 7 };

const pieces = (text: string): string[] => text.match(/[\s\S]{1,5}/gu) ?? [];

/** The messages of a reply, one for each piece of the stream. */
function messagesOf(reply: Reply, request: ChatRequest): object[] {
  const isNative = request.tools !== undefined;
  const content = isNative ? reply.text : (reply.written ?? reply.text);
  const calls = isNative ? (reply.calls ?? []) : [];
  return [
    ...pieces(reply.thinking ?? "").map((piece) => ({ thinking: piece })),
    ...pieces(content ?? "").map((piece) => ({ content: piece })),
    ...calls.map((call, index) => ({
      tool_calls: [{ index, id: `call_${index}`, function: call }],
    })),
  ];
}

const joined = (messages: object[]): object => {
  const parts = messages as Array<{ content?: string; tool_calls?: object[] }>;
  const calls = parts.flatMap(({ tool_calls = [] }) => tool_calls);
  return {
    role: "assistant",
    content: parts.map(({ content = "" }) => content).join(""),
    ...(calls.length > 0 && { tool_calls: calls }),
  };
};

/** OpenAI sends the arguments of a call as text. */
const withTextArguments = (message: object): object => {
  const { tool_calls: calls } = message as {
    tool_calls?: Array<{ function: Call }>;
  };
  return {
    ...message,
    ...(calls && {
      tool_calls: calls.map((call) => ({
        ...call,
        type: "function",
        function: {
          name: call.function.name,
          arguments: JSON.stringify(call.function.arguments),
        },
      })),
    }),
  };
};

function answerAsOpenAI(
  res: ServerResponse,
  request: ChatRequest,
  reply: Reply,
): void {
  const messages = messagesOf(reply, request).map(withTextArguments);
  const { model } = request;
  const usage = {
    prompt_tokens: USAGE.input,
    completion_tokens: USAGE.output,
    total_tokens: USAGE.input + USAGE.output,
  };
  const hasCalls = messages.some((message) => "tool_calls" in message);
  const finish_reason = reply.cutOff
    ? "length"
    : hasCalls
      ? "tool_calls"
      : "stop";
  if (!request.stream) {
    const choices = [{ index: 0, message: joined(messages), finish_reason }];
    res.end(JSON.stringify({ id: "c", model, choices, usage }));
    return;
  }
  res.setHeader("content-type", "text/event-stream");
  const send = (data: object): unknown =>
    res.write(`data: ${JSON.stringify({ id: "c", model, ...data })}\n\n`);
  for (const delta of messages) {
    send({ choices: [{ index: 0, delta, finish_reason: null }] });
  }
  send({ choices: [{ index: 0, delta: {}, finish_reason }] });
  send({ choices: [], usage });
  res.end("data: [DONE]\n\n");
}

function answerAsOllama(
  res: ServerResponse,
  request: ChatRequest,
  reply: Reply,
): void {
  const messages = messagesOf(reply, request);
  const { model } = request;
  const last = {
    done: true,
    done_reason: reply.cutOff ? "length" : "stop",
    prompt_eval_count: USAGE.input,
    eval_count: USAGE.output,
  };
  if (!request.stream) {
    res.end(JSON.stringify({ model, message: joined(messages), ...last }));
    return;
  }
  res.setHeader("content-type", "application/x-ndjson");
  const lines = [
    ...messages.map((message) => ({
      message: { role: "assistant", content: "", ...message },
      done: false,
    })),
    { message: { role: "assistant", content: "" }, ...last },
  ];
  res.end(
    lines.map((line) => `${JSON.stringify({ model, ...line })}\n`).join(""),
  );
}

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

const proxyEntry = join(fileURLToPath(import.meta.url), "../../../../index.js");

export interface Proxy {
  base: string;
  /** What the backend was asked, in order. */
  requests: ChatRequest[];
  stop(): Promise<void>;
}

/** ToolBridge in front of a backend that answers by the name of the model. */
export async function startProxy(
  mode: BackendMode,
  replies: ReadonlyMap<string, Reply>,
): Promise<Proxy> {
  const requests: ChatRequest[] = [];
  const answer = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    let body = "";
    for await (const chunk of req.setEncoding("utf8")) {
      body += chunk;
    }
    const request = JSON.parse(body || "{}") as ChatRequest;
    const reply = replies.get(request.model);
    res.setHeader("content-type", "application/json");
    if (reply) {
      requests.push(request);
    }
    if (!reply) {
      res.writeHead(404).end("{}");
    } else if (mode === "openai") {
      answerAsOpenAI(res, request, reply);
    } else {
      answerAsOllama(res, request, reply);
    }
  };
  const backend = createServer((req, res) => void answer(req, res));
  const backendUrl = `http://127.0.0.1:${await listen(backend)}`;
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), "toolbridge-table-"));
  const child = spawn(process.execPath, [proxyEntry], {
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
  for (let isReady = false; !isReady;) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    isReady = await fetch(`${base}/healthz`).then(
      ({ ok }) => ok,
      () => false,
    );
  }
  return {
    base,
    requests,
    async stop() {
      await stopProcess(child);
      backend.closeAllConnections();
      backend.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
