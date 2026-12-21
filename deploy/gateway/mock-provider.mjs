import { createServer } from "node:http";

const name = process.env.MOCK_PROVIDER ?? "mock";
const port = Number(process.env.MOCK_PORT ?? 3400);
const delayMs = Number(process.env.MOCK_DELAY_MS ?? 5);

function reply(res, body) {
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

function complete(res, model, content) {
  reply(res, {
    id: "chatcmpl-local",
    object: "chat.completion",
    created: 1750000000,
    model,
    provider: name,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
  });
}

function stream(res, model, content) {
  res.setHeader("Content-Type", "text/event-stream");
  const chunk = (choices, usage) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-local",
      object: "chat.completion.chunk",
      created: 1750000000,
      model,
      choices,
      usage,
    })}\n\n`;
  res.write(
    chunk([
      { index: 0, delta: { role: "assistant", content }, finish_reason: null },
    ]),
  );
  res.end(
    chunk([{ index: 0, delta: {}, finish_reason: "stop" }]) +
      chunk([], { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }) +
      "data: [DONE]\n\n",
  );
}

createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
    res.writeHead(404).end();
    return;
  }
  req.setEncoding("utf8");
  let data = "";
  req.on("data", (chunk) => {
    data += chunk;
  });
  req.on("end", () => {
    try {
      const body = JSON.parse(data);
      const content = body.messages?.some((message) =>
        String(message.content).includes("weather"),
      )
        ? "<toolbridge_calls><weather><city>Paris</city></weather></toolbridge_calls>"
        : `hello from ${name}`;
      setTimeout(() => {
        if (body.stream) {
          stream(res, body.model, content);
        } else {
          complete(res, body.model, content);
        }
      }, delayMs);
    } catch {
      res.writeHead(400).end();
    }
  });
}).listen(port, "0.0.0.0");
