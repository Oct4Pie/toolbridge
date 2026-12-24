import { logger } from "../../logging/index.js";

import type { BackendError } from "../../types/index.js";

// Backends that refused stream_options, as url|model. In memory only, so a
// restart gives each of them a clean attempt.
const refusing = new Set<string>();

/**
 * Whether a backend refused a request because of stream_options. Its error
 * names the field: "Unrecognized request argument supplied: stream_options",
 * "Validation error at #/stream_options: Extra inputs are not permitted".
 */
function isRefusal(error: unknown): boolean {
  const { status, upstreamMessage = "" } = error as Partial<BackendError>;
  return (
    (status === 400 || status === 422) &&
    upstreamMessage.includes("stream_options")
  );
}

/**
 * Sends a streaming request that asks for token usage. If the backend doesn't
 * know stream_options, sends it again without, which only costs the usage. The
 * refusal is remembered if that works.
 */
export async function sendWithStreamOptions<T>(
  url: string,
  model: string,
  send: (withStreamOptions: boolean) => Promise<T>,
): Promise<T> {
  const key = `${url}|${model}`;
  if (refusing.has(key)) {
    return send(false);
  }
  try {
    return await send(true);
  } catch (error: unknown) {
    if (!isRefusal(error)) {
      throw error;
    }
    const response = await send(false);
    refusing.add(key);
    logger.warn(
      `[BACKEND REQUEST] The backend refuses stream_options for ${model || "this model"}, so streamed replies come without token usage.`,
    );
    return response;
  }
}

/** Test hook. */
export function forgetRefusedStreamOptions(): void {
  refusing.clear();
}
