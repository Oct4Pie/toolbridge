import logger from "./logger.js";

const MAX_LINES = 5;
const MAX_TYPE = 60;

const lines = new Set<string>();
let more = 0;

function flush(): void {
  lines.forEach((line) => logger.warn(line));
  if (more > 0) {
    logger.warn(`Dropping ${more} more parts of the same request`);
  }
  lines.clear();
  more = 0;
}

/**
 * Logs a part of a request that can't be passed on. A request can have any
 * number of them, so each kind is logged once, and only a few kinds. It is
 * converted in one go, so the lines waiting here are all from one request.
 */
export function logDropped(what: string, type?: unknown): void {
  if (lines.size === 0) {
    queueMicrotask(flush);
  }
  const kind = typeof type === "string" ? type.slice(0, MAX_TYPE) : typeof type;
  const line = `${what}${type === undefined ? "" : ` ${kind}`}`;
  if (lines.has(line)) {
    return;
  }
  if (lines.size < MAX_LINES) {
    lines.add(line);
  } else {
    more++;
  }
}
