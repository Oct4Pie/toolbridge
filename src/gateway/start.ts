import { PROXY_HOST, PROXY_PORT } from "../config.js";

import { createGateway } from "./app.js";
import { loadGatewaySettings } from "./settings.js";
import { startTracing, structuredLog } from "./telemetry.js";

export function startGateway(): void {
  if (!Number.isInteger(PROXY_PORT) || PROXY_PORT < 1 || PROXY_PORT > 65535) {
    throw new Error("PROXY_PORT must be an integer between 1 and 65535");
  }
  const settings = loadGatewaySettings();
  const tracing = startTracing();
  const gateway = createGateway(settings);
  const server = gateway.app.listen(PROXY_PORT, PROXY_HOST, (error) => {
    if (error) {
      throw error;
    }
    structuredLog("gateway_listening", { host: PROXY_HOST, port: PROXY_PORT });
  });
  const shutdown = (): void => {
    const force = setTimeout(() => server.closeAllConnections(), 20000);
    force.unref();
    server.close(() => {
      clearTimeout(force);
      void Promise.allSettled([gateway.close(), tracing.shutdown()]);
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
