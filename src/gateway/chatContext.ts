import type { RequestFormat } from "../types/index.js";
import type { Response } from "express";

export interface ManagedChat {
  dispatch(
    translate: (format: RequestFormat) => Promise<unknown>,
  ): Promise<{ body: unknown; format: RequestFormat }>;
  serverTiming(): string;
  streamError(response: Response, format: RequestFormat): void;
}
