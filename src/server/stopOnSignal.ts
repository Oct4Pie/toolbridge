import { logger } from "../logging/index.js";

import type { Server } from "node:http";

// Docker kills a container 10 seconds after asking it to stop.
const GRACE_MS = 8_000;

/** On Ctrl+C or `docker stop`, lets the running replies finish, then exits. */
export function stopOnSignal(server: Server): void {
  const stop = (signal: NodeJS.Signals): void => {
    logger.info(`[SERVER] ${signal}: stopping once running replies are done.`);
    server.close(() => process.exit(0));
    // A connection that a client keeps open counts as running until it is idle.
    setInterval(() => server.closeIdleConnections(), 100);
    setTimeout(() => {
      logger.warn(
        `[SERVER] Replies still running after ${GRACE_MS / 1000} s were cut off.`,
      );
      process.exit(0);
    }, GRACE_MS);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
