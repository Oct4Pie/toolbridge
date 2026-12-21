import type { Readable } from "node:stream";

const maxErrorBytes = 64 * 1024;
const errorReadMs = 3000;

export async function streamToString(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  const timer = setTimeout(
    () => stream.destroy(new Error("Upstream error body timed out")),
    errorReadMs,
  );
  timer.unref();
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.length;
      if (length > maxErrorBytes) {
        throw new Error("Upstream error body is too large");
      }
      chunks.push(bytes);
    }
    return Buffer.concat(chunks, length).toString("utf8");
  } finally {
    clearTimeout(timer);
  }
}
