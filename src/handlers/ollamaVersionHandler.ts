import { logger } from "../logging/index.js";

import type { Request, Response } from "express";

export default async function ollamaVersionHandler(
  _req: Request,
  res: Response,
): Promise<void> {
  logger.debug(
    `[OLLAMA VERSION] Returning synthetic version (backend doesn't support /api/version)`,
  );

  res.status(200).json({
    version: "0.12.6",
  });
}
