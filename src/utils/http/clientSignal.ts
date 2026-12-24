import type { Response } from "express";

/** Aborts when the client leaves before its reply is complete. */
export function clientSignal(res: Response): AbortSignal {
  const controller = new AbortController();
  res.once("close", () => {
    if (!res.writableFinished) {
      controller.abort();
    }
  });
  if (res.destroyed) {
    controller.abort();
  }
  return controller.signal;
}
