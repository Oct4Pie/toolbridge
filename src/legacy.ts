import os from "os";

import chalk from "chalk";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import stringWidth from "string-width";

import {
  BACKEND_LLM_BASE_URL,
  BACKEND_MODE,
  CHAT_COMPLETIONS_FULL_URL,
  PROXY_HOST,
  PROXY_PORT,
  SERVING_MODE,
  OLLAMA_EFFECTIVE_BACKEND_URL,
  TOOLBRIDGE_API_KEYS,
  OLLAMA_MANAGEMENT_ENABLED,
  IS_LOCAL_ONLY,
  IS_OLLAMA_MODE,
  validateConfig,
} from "./config.js";
import { OLLAMA_ENDPOINTS, OPENAI_ENDPOINTS } from "./constants/endpoints.js";
import {
  anthropicErrors,
  countTokensHandler,
  messagesHandler,
} from "./handlers/adapters/messages.js";
import {
  inputTokensHandler,
  responsesHandler,
  storedResponseHandler,
} from "./handlers/adapters/responses/index.js";
import chatCompletionsHandler from "./handlers/chatHandler.js";
import ollamaGenerateHandler from "./handlers/ollamaGenerateHandler.js";
import ollamaShowHandler from "./handlers/ollamaShowHandler.js";
import ollamaTagsHandler from "./handlers/ollamaTagsHandler.js";
import ollamaVersionHandler from "./handlers/ollamaVersionHandler.js";
import openaiModelInfoHandler from "./handlers/openaiModelInfoHandler.js";
import openaiModelsHandler from "./handlers/openaiModelsHandler.js";
import { logger } from "./logging/index.js";
import { createClientAuth } from "./server/clientAuth.js";
import genericProxy, { restrictProxyRoutes } from "./server/genericProxy.js";
import { jsonBody } from "./server/jsonBody.js";
import ollamaProxy from "./server/ollamaProxy.js";
import { stopOnSignal } from "./server/stopOnSignal.js";
import { modelService } from "./services/index.js";
import { requestLog } from "./utils/http/requestLog.js";

import type { Server } from "http";
import type { AddressInfo } from "net";

validateConfig();

const app = express();
app.disable("x-powered-by");

app.use("/v1/messages", anthropicErrors);
app.use(createClientAuth(TOOLBRIDGE_API_KEYS));

app.get("/healthz", (_req: Request, res: Response) => {
  res
    .status(200)
    .json({ status: "ok", uptime_s: Math.round(process.uptime()) });
});

app.get("/readyz", (_req: Request, res: Response) => {
  res.status(200).json({ status: "ready" });
});

app.get("/", (_req: Request, res: Response) => {
  res.json({
    message: "OpenAI Tool Proxy Server is running.",
    status: "OK",
    chat_endpoint: OPENAI_ENDPOINTS.CHAT_COMPLETIONS,
    generic_proxy_base: "/v1",
    target_backend: BACKEND_LLM_BASE_URL,
    target_chat_endpoint: CHAT_COMPLETIONS_FULL_URL,
  });
});

app.post(
  OPENAI_ENDPOINTS.CHAT_COMPLETIONS,
  jsonBody,
  requestLog,
  chatCompletionsHandler,
);

app.post("/v1/messages", jsonBody, requestLog, messagesHandler);
app.post("/v1/messages/count_tokens", jsonBody, countTokensHandler);

app.post(
  OPENAI_ENDPOINTS.RESPONSES,
  jsonBody,
  requestLog,
  responsesHandler(chatCompletionsHandler),
);
app.post(
  `${OPENAI_ENDPOINTS.RESPONSES}/input_tokens`,
  jsonBody,
  inputTokensHandler,
);
app.get(`${OPENAI_ENDPOINTS.RESPONSES}/:id`, storedResponseHandler);
app.delete(`${OPENAI_ENDPOINTS.RESPONSES}/:id`, storedResponseHandler);

app.post(OLLAMA_ENDPOINTS.CHAT, jsonBody, requestLog, chatCompletionsHandler);

app.post(
  OLLAMA_ENDPOINTS.GENERATE,
  jsonBody,
  requestLog,
  ollamaGenerateHandler,
);

app.get(OPENAI_ENDPOINTS.MODELS, openaiModelsHandler);
// Names such as openai/gpt-4o have a slash.
app.get(`${OPENAI_ENDPOINTS.MODELS}/*model`, openaiModelInfoHandler);

if (SERVING_MODE === "ollama") {
  app.get(OLLAMA_ENDPOINTS.TAGS, ollamaTagsHandler);
  app.post(OLLAMA_ENDPOINTS.SHOW, jsonBody, ollamaShowHandler);

  if (!IS_OLLAMA_MODE) {
    app.get(OLLAMA_ENDPOINTS.VERSION, ollamaVersionHandler);
  }

  logger.info(
    `[SERVER] Ollama translation endpoints ENABLED: ${OLLAMA_ENDPOINTS.TAGS}, ${OLLAMA_ENDPOINTS.SHOW}, ${OLLAMA_ENDPOINTS.VERSION}`,
  );
  logger.info(
    `[SERVER]   Translation: ${BACKEND_MODE.toUpperCase()} backend -> Ollama format`,
  );
}

if (IS_OLLAMA_MODE) {
  if (OLLAMA_MANAGEMENT_ENABLED) {
    app.post(OLLAMA_ENDPOINTS.CREATE, ollamaProxy);
    app.post(OLLAMA_ENDPOINTS.COPY, ollamaProxy);
    app.delete(OLLAMA_ENDPOINTS.DELETE, ollamaProxy);
    app.post(OLLAMA_ENDPOINTS.PULL, ollamaProxy);
    app.post(OLLAMA_ENDPOINTS.PUSH, ollamaProxy);
    app.head("/api/blobs/:digest", ollamaProxy);
    app.post("/api/blobs/:digest", ollamaProxy);
  }

  app.post("/api/embed", ollamaProxy);
  app.post("/api/embeddings", ollamaProxy);

  app.get("/api/ps", ollamaProxy);
  app.get(OLLAMA_ENDPOINTS.VERSION, ollamaProxy);

  logger.info(
    `[SERVER] Ollama proxy endpoints ENABLED (backend is Ollama, model management ${OLLAMA_MANAGEMENT_ENABLED ? "on" : "off"})`,
  );
  logger.info(
    `[SERVER]   Proxying management operations to: ${OLLAMA_EFFECTIVE_BACKEND_URL}`,
  );
}

if (SERVING_MODE === "ollama" && !IS_OLLAMA_MODE) {
  logger.info(
    `[SERVER] Note: Ollama management endpoints (/api/create, /api/pull, /api/push) are DISABLED`,
  );
  logger.info(
    `[SERVER]       These require an actual Ollama backend for model management.`,
  );
  logger.info(
    `[SERVER]       Translation-capable endpoints (/api/tags, /api/show, /api/version) are ENABLED.`,
  );
} else if (SERVING_MODE !== "ollama") {
  logger.info(
    `[SERVER] Ollama endpoints DISABLED (serving mode is ${SERVING_MODE.toUpperCase()})`,
  );
}

app.use("/v1", restrictProxyRoutes, genericProxy);

app.use((_req: Request, res: Response) => {
  logger.warn("[PROXY] 404 Not Found:", _req.originalUrl);
  res.status(404).json({
    error: "Endpoint not found",
    message: "This route is not handled by the proxy server.",
  });
});

app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  const status =
    typeof (err as { status?: unknown }).status === "number"
      ? (err as { status: number }).status
      : 500;
  const message = err instanceof Error ? err.message : String(err);
  logger.error(
    `[SERVER] ${req.method} ${req.originalUrl} failed (${status}): ${message}`,
  );
  if (res.headersSent) {
    res.end();
    return;
  }
  res.status(status).json({
    error: {
      message: status < 500 ? message : "Internal server error",
      type: status < 500 ? "invalid_request_error" : "server_error",
    },
  });
});

async function warmModelCaches(): Promise<void> {
  try {
    await modelService.preloadModelCache();
    logger.info("[SERVER] Model cache warmed successfully");
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`[SERVER] Failed to warm model cache: ${message}`);
    if (error) {
      logger.debug("[SERVER] Model cache warm failure details", error);
    }
  }
}

function getNetworkIP(): string {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    const networkInterface = interfaces[name];
    if (networkInterface) {
      for (const net of networkInterface) {
        if (net.family === "IPv4" && !net.internal) {
          return net.address;
        }
      }
    }
  }
  return "localhost";
}

function startServer(): void {
  const server: Server = app.listen(PROXY_PORT, PROXY_HOST, (error) => {
    if (error) {
      return; // The "error" listener below reports it.
    }
    const addressInfo = server.address() as AddressInfo | null;

    const actualPort = addressInfo?.port ?? Number(PROXY_PORT);
    const host = addressInfo?.address ?? PROXY_HOST;

    const BOX_WIDTH = 51;

    const BOX_CHAR = {
      topLeft: "+",
      topRight: "+",
      bottomLeft: "+",
      bottomRight: "+",
      horizontal: "-",
      vertical: "|",
      leftT: "+",
      rightT: "+",
      topT: "+",
      bottomT: "+",
      cross: "+",
    };

    function createAlignedLine(text: string): string {
      const plainText = text.replace(/\x1b\[[0-9;]*m/g, "");
      const textWidth = stringWidth(plainText);
      const padding = Math.max(0, BOX_WIDTH - 2 - textWidth);
      const leftPadding = Math.floor(padding / 2);
      const rightPadding = padding - leftPadding;

      return (
        chalk.bold.blue(BOX_CHAR.vertical) +
        " ".repeat(leftPadding) +
        text +
        " ".repeat(rightPadding) +
        chalk.bold.blue(BOX_CHAR.vertical)
      );
    }

    const topBorder = chalk.bold.blue(
      BOX_CHAR.topLeft +
        BOX_CHAR.horizontal.repeat(BOX_WIDTH - 2) +
        BOX_CHAR.topRight,
    );

    const middleSeparator = chalk.bold.blue(
      BOX_CHAR.leftT +
        BOX_CHAR.horizontal.repeat(BOX_WIDTH - 2) +
        BOX_CHAR.rightT,
    );

    const bottomBorder = chalk.bold.blue(
      BOX_CHAR.bottomLeft +
        BOX_CHAR.horizontal.repeat(BOX_WIDTH - 2) +
        BOX_CHAR.bottomRight,
    );

    logger.info("");
    logger.info(topBorder);
    logger.info(
      createAlignedLine(
        chalk.bold.green("ToolBridge") +
          chalk.dim(" - LLM Function Calling Proxy"),
      ),
    );
    logger.info(
      createAlignedLine(chalk.dim(`   Running on port: ${actualPort}`)),
    );
    logger.info(createAlignedLine(chalk.dim(`   Binding address: ${host}`)));

    logger.info(
      createAlignedLine(
        chalk.yellow("> ") +
          chalk.cyan(`Serving mode:  `) +
          chalk.green(`${SERVING_MODE.toUpperCase()}`),
      ),
    );
    logger.info(
      createAlignedLine(
        chalk.yellow("> ") +
          chalk.cyan(`Backend mode:  `) +
          chalk.green(`${BACKEND_MODE.toUpperCase()}`),
      ),
    );
    logger.info(
      createAlignedLine(
        chalk.yellow("> ") +
          chalk.cyan(`Backend URL:   `) +
          chalk.green(`${BACKEND_LLM_BASE_URL}`),
      ),
    );

    logger.info(middleSeparator);
    logger.info(createAlignedLine(chalk.magenta("Available Endpoints:")));

    logger.info(
      createAlignedLine(
        chalk.cyan(`  - ${OPENAI_ENDPOINTS.CHAT_COMPLETIONS} (OpenAI)`),
      ),
    );
    logger.info(
      createAlignedLine(
        chalk.cyan(`  - ${OPENAI_ENDPOINTS.MODELS} (OpenAI models API)`),
      ),
    );

    if (SERVING_MODE === "ollama") {
      logger.info(
        createAlignedLine(
          chalk.cyan(`  - ${OLLAMA_ENDPOINTS.CHAT} (Ollama w/ translation)`),
        ),
      );
      logger.info(
        createAlignedLine(
          chalk.cyan(
            `  - ${OLLAMA_ENDPOINTS.GENERATE} (Ollama w/ translation)`,
          ),
        ),
      );
      logger.info(
        createAlignedLine(
          chalk.cyan(`  - ${OLLAMA_ENDPOINTS.TAGS} (Ollama w/ translation)`),
        ),
      );
      logger.info(
        createAlignedLine(
          chalk.cyan(`  - ${OLLAMA_ENDPOINTS.SHOW} (Ollama w/ translation)`),
        ),
      );
      logger.info(
        createAlignedLine(
          chalk.cyan(`  - ${OLLAMA_ENDPOINTS.VERSION} (Ollama)`),
        ),
      );

      if (IS_OLLAMA_MODE) {
        logger.info(
          createAlignedLine(chalk.cyan(`  - /api/* (Ollama management)`)),
        );
      }
    }
    logger.info(middleSeparator);
    logger.info(createAlignedLine(chalk.magenta("Access URLs:")));
    logger.info(
      createAlignedLine(
        chalk.cyan(`  Local:   http://localhost:${actualPort}/`),
      ),
    );
    logger.info(
      createAlignedLine(
        chalk.cyan(
          IS_LOCAL_ONLY
            ? "  Network: off (PROXY_HOST=0.0.0.0 turns it on)"
            : `  Network: http://${getNetworkIP()}:${actualPort}/`,
        ),
      ),
    );
    logger.info(bottomBorder + "\n");
  });

  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.syscall === "getaddrinfo" || error.code === "EADDRNOTAVAIL") {
      logger.error(
        `\n[ERROR] Cannot listen on ${PROXY_HOST}. Set PROXY_HOST to 127.0.0.1, 0.0.0.0 or an address of this computer.`,
      );
      process.exit(1);
    }
    if (error.syscall !== "listen") {
      throw error;
    }

    const bind =
      typeof PROXY_PORT === "string"
        ? "Pipe " + PROXY_PORT
        : "Port " + PROXY_PORT;

    switch (error.code) {
      case "EACCES":
        logger.error(`\n[ERROR] ${bind} requires elevated privileges.`);
        process.exit(1);
        break;
      case "EADDRINUSE":
        logger.error(`\n[ERROR] ${bind} is already in use.`);
        process.exit(1);
        break;
      default:
        throw error;
    }
  });

  stopOnSignal(server);
}

// Listen first and warm the model cache in the background: a slow or
// unreachable backend must not keep the port closed until the 30 s fetch
// timeout. A request that arrives during the warm-up joins the same fetch.
startServer();
void warmModelCaches();
