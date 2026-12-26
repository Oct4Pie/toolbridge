import type { Call } from "./backend.js";

/** A reply as a client understands it, whichever API it uses. */
export interface Outcome {
  text: string;
  calls: Call[];
  end: "done" | "calls" | "cut off";
  usage: { input: number; output: number };
}

interface Tool {
  name: string;
  description: string;
  parameters: object;
}

type Json = Record<string, any>;

export interface Client {
  path: string;
  request(tools: Tool[]): object;
  /** Reads a whole reply. */
  whole(body: Json): Outcome;
  /** Reads the events of a streamed one. */
  streamed(events: Json[]): Outcome;
}

const PROMPT = "Do it.";
const messages = [{ role: "user", content: PROMPT }];
const functions = (tools: Tool[]): object[] =>
  tools.map((tool) => ({ type: "function", function: tool }));

const endOf = (reason: unknown): Outcome["end"] =>
  /length|max/.test(String(reason))
    ? "cut off"
    : String(reason).includes("tool")
      ? "calls"
      : "done";

/** Puts pieces of calls together that share an index. */
class CallPieces {
  private readonly calls: Array<{ name: string; json: string }> = [];

  add(index: number, name = "", json = ""): void {
    const call = (this.calls[index] ??= { name: "", json: "" });
    call.name += name;
    call.json += json;
  }

  get all(): Call[] {
    return this.calls.map(({ name, json }) => ({
      name,
      arguments: JSON.parse(json || "{}") as Call["arguments"],
    }));
  }
}

const chatCompletions: Client = {
  path: "/v1/chat/completions",
  request: (tools) => ({
    messages,
    tools: functions(tools),
    stream_options: { include_usage: true },
  }),
  whole({ choices: [{ message, finish_reason }], usage }) {
    return {
      text: message.content ?? "",
      calls: (message.tool_calls ?? []).map((call: Json) => ({
        name: call["function"].name,
        arguments: JSON.parse(call["function"].arguments),
      })),
      end: endOf(finish_reason),
      usage: { input: usage.prompt_tokens, output: usage.completion_tokens },
    };
  },
  streamed(events) {
    const calls = new CallPieces();
    let text = "";
    let end: unknown;
    let usage: Json = {};
    for (const event of events) {
      usage = event["usage"] ?? usage;
      const choice = event["choices"]?.[0];
      text += choice?.delta?.content ?? "";
      end = choice?.finish_reason ?? end;
      for (const { index, function: fn } of choice?.delta?.tool_calls ?? []) {
        calls.add(index, fn?.name, fn?.arguments);
      }
    }
    return {
      text,
      calls: calls.all,
      end: endOf(end),
      usage: {
        input: usage["prompt_tokens"],
        output: usage["completion_tokens"],
      },
    };
  },
};

const messagesApi: Client = {
  path: "/v1/messages",
  request: (tools) => ({
    messages,
    max_tokens: 100,
    tools: tools.map(({ name, description, parameters }) => ({
      name,
      description,
      input_schema: parameters,
    })),
  }),
  whole({ content, stop_reason, usage }) {
    const blocks = content as Json[];
    return {
      text: blocks.map((block) => block["text"] ?? "").join(""),
      calls: blocks
        .filter(({ type }) => type === "tool_use")
        .map((block) => ({ name: block["name"], arguments: block["input"] })),
      end: endOf(stop_reason),
      usage: { input: usage.input_tokens, output: usage.output_tokens },
    };
  },
  streamed(events) {
    const blocks: Json[] = [];
    let last: Json = {};
    for (const event of events) {
      const { index, content_block: block, delta } = event;
      if (event["type"] === "content_block_start") {
        blocks[index] = { ...block, json: "" };
      } else if (event["type"] === "content_block_delta") {
        const open = blocks[index] ?? {};
        open["text"] += delta.text ?? "";
        open["json"] += delta.partial_json ?? "";
      } else if (event["type"] === "message_delta") {
        last = event;
      }
    }
    return messagesApi.whole({
      content: blocks.map((block) =>
        block["type"] === "tool_use"
          ? {
              type: "tool_use",
              name: block["name"],
              input: JSON.parse(block["json"] || "{}"),
            }
          : { type: "text", text: block["text"] },
      ),
      stop_reason: last["delta"]?.stop_reason,
      usage: last["usage"],
    });
  },
};

const responsesApi: Client = {
  path: "/v1/responses",
  request: (tools) => ({
    input: PROMPT,
    tools: tools.map((tool) => ({ type: "function", ...tool })),
  }),
  whole({ output, status, incomplete_details: details, usage }) {
    const items = output as Json[];
    const calls = items.filter(({ type }) => type === "function_call");
    return {
      text: items
        .flatMap((item) => item["content"] ?? [])
        .map((part: Json) => part["text"] ?? "")
        .join(""),
      calls: calls.map((item) => ({
        name: item["name"],
        arguments: JSON.parse(item["arguments"]),
      })),
      end:
        status === "incomplete"
          ? endOf(details?.reason)
          : calls.length > 0
            ? "calls"
            : "done",
      usage: { input: usage.input_tokens, output: usage.output_tokens },
    };
  },
  streamed(events) {
    const last = events.at(-1)?.["response"] as Json;
    const deltas = events
      .filter(({ type }) => type === "response.output_text.delta")
      .map((event) => event["delta"])
      .join("");
    return { ...responsesApi.whole(last), text: deltas };
  },
};

/** Ollama has no finish reason for calls. */
const ollama = (path: string, request: object): Client => ({
  path,
  request: (tools) => ({ ...request, tools: functions(tools) }),
  whole(body) {
    return this.streamed([body]);
  },
  streamed(events) {
    const calls = events.flatMap(
      ({ message, tool_calls }) => message?.tool_calls ?? tool_calls ?? [],
    );
    const last = events.at(-1) ?? {};
    const end = endOf(last["done_reason"]);
    return {
      text: events
        .map(({ message, response }) => message?.content ?? response ?? "")
        .join(""),
      calls: calls.map(({ function: fn }: Json) => ({
        name: fn.name,
        arguments: fn.arguments,
      })),
      end: end === "done" && calls.length > 0 ? "calls" : end,
      usage: { input: last["prompt_eval_count"], output: last["eval_count"] },
    };
  },
});

export const CLIENTS: Client[] = [
  chatCompletions,
  messagesApi,
  responsesApi,
  ollama("/api/chat", { messages }),
  ollama("/api/generate", { prompt: PROMPT }),
];

/** Sends a request, and reads the reply as the client would. */
export async function ask(
  base: string,
  client: Client,
  options: { model: string; tools: Tool[]; stream: boolean; native: boolean },
): Promise<Outcome> {
  const { model, tools, stream, native } = options;
  const response = await fetch(base + client.path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-toolbridge-pass-tools": String(native),
    },
    body: JSON.stringify({ ...client.request(tools), model, stream }),
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${body}`);
  }
  if (!stream) {
    return client.whole(JSON.parse(body) as Json);
  }
  const events = body
    .split("\n")
    .map((line) => line.replace(/^data:/, "").trim())
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Json);
  return client.streamed(events);
}
