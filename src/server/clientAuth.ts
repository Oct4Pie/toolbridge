import { createHash, timingSafeEqual } from "crypto";

import { logger } from "../logging/index.js";

import type { NextFunction, Request, Response } from "express";

const PUBLIC_PATHS = new Set(["/healthz", "/readyz"]);

const digest = (value: string): Buffer =>
  createHash("sha256").update(value).digest();

function extractClientKey(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  const apiKey = req.headers["x-api-key"];
  return typeof apiKey === "string" && apiKey.trim() !== ""
    ? apiKey.trim()
    : undefined;
}

export function createClientAuth(
  allowedKeys: string[],
): (req: Request, res: Response, next: NextFunction) => void {
  // Fixed-length digests for timingSafeEqual
  const allowedDigests = allowedKeys.map(digest);

  return (req: Request, res: Response, next: NextFunction): void => {
    if (allowedDigests.length === 0 || PUBLIC_PATHS.has(req.path)) {
      next();
      return;
    }

    const presented = extractClientKey(req);
    const presentedDigest =
      presented === undefined ? undefined : digest(presented);
    const authorized =
      presentedDigest !== undefined &&
      allowedDigests.some((allowed) =>
        timingSafeEqual(allowed, presentedDigest),
      );

    if (!authorized) {
      logger.warn(
        `[AUTH] Rejected ${req.method} ${req.path} from ${req.ip ?? "unknown"}: ${presented === undefined ? "missing" : "invalid"} API key`,
      );
      res.status(401).json({
        error: {
          message:
            "Invalid or missing API key. Send 'Authorization: Bearer <key>' or 'x-api-key: <key>'.",
          type: "invalid_request_error",
          code: "invalid_api_key",
        },
      });
      return;
    }

    // Don't forward the client key to the backend
    delete req.headers.authorization;
    delete req.headers["x-api-key"];
    next();
  };
}
