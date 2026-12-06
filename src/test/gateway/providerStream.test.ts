import assert from "node:assert/strict";

import { trackedStream, type TokenUsage } from "../../gateway/providerStream.js";

import type { ProviderFormat, ProviderSettings } from "../../gateway/settings.js";

function observe(format: ProviderFormat, chunks: Uint8Array[]) {
  const controller = new AbortController();
  const output: Uint8Array[] = [];
  const statuses: number[] = [];
  const usages: TokenUsage[] = [];
  let failed = false;
  const source = new ReadableStream<Uint8Array>({
    start(stream) {
      for (const chunk of chunks) stream.enqueue(chunk);
      stream.close();
    },
  });
  const provider: ProviderSettings = {
    id: "test", url: "http://127.0.0.1", format, timeoutMs: 1000,
    streamIdleMs: 1000, streamUsage: false, retries: 0,
  };
  const consume = async () => {
    for await (const bytes of trackedStream(source, provider, {
      controller,
      call: {
        signal: new AbortController().signal,
        receivedUsage: (usage) => usages.push(usage),
        streamFailed: () => { failed = true; },
      },
      finish: (status) => statuses.push(status),
    })) output.push(bytes);
  };
  return {
    consume, usages, statuses, output,
    get failed() { return failed; },
  };
}

const streams = {
  openai: [
    ': keepalive\r\n\r\n',
    'data: {"usage":\r\ndata: {"prompt_tokens":7},"choices":[{"delta":{"content":"雪🌊"}}]}\r\n\r\n',
    'data:{"usage":{"prompt_tokens":-1,"completion_tokens":0}}\r\n\r\n',
    'data: [DONE]\r\n\r\n',
  ],
  ollama: [
    '{"message":{"content":"雪🌊"},"prompt_eval_count":7,"done":false}\r\n',
    '{"prompt_eval_count":"99","eval_count":0,"done":true}',
  ],
} as const;

describe("provider stream observation", () => {
  for (const format of ["openai", "ollama"] as const) {
    it(`preserves content, completion and partial usage at every ${format} split point`, async () => {
      const input = Buffer.from(streams[format].join(""));
      const partitions = Array.from({ length: input.length - 1 }, (_, i) => [
        input.subarray(0, i + 1), input.subarray(i + 1),
      ]);
      partitions.push([input], Array.from(input, (byte) => Buffer.from([byte])));
      const expected = format === "openai"
        ? 'data: {"usage":{"prompt_tokens":7},"choices":[{"delta":{"content":"雪🌊"}}]}\n\n'
          + 'data: {"usage":{"prompt_tokens":-1,"completion_tokens":0}}\n\ndata: [DONE]\n\n'
        : streams.ollama.join("").replaceAll("\r\n", "\n") + "\n";
      for (const [index, chunks] of partitions.entries()) {
        const observed = observe(format, chunks);
        await observed.consume();
        assert.equal(Buffer.concat(observed.output).toString(), expected, `partition ${index}`);
        assert.deepEqual(observed.usages.at(-1), { promptTokens: 7, completionTokens: 0 }, `partition ${index}`);
        assert.deepEqual([...new Set(observed.statuses)], [200], `partition ${index}`);
        assert.equal(observed.failed, false, `partition ${index}`);
      }
    });
  }

  it("withholds an unterminated SSE terminal event", async () => {
    const observed = observe("openai", [Buffer.from("data: [DONE]\n")]);
    await assert.rejects(observed.consume(), /Provider stream ended before completion/);
    assert.deepEqual(observed.output, []);
    assert.deepEqual([...new Set(observed.statuses)], [502]);
  });

  it("keeps observed usage but fails a committed stream on an upstream error event", async () => {
    const first = Buffer.from('data: {"usage":{"prompt_tokens":7}}\n\n');
    const error = Buffer.from('data: {"error":{"message":"provider detail"}}\n\ndata: [DONE]\n\n');
    const observed = observe("openai", [Buffer.concat([first, error])]);
    await assert.rejects(observed.consume(), /^Error: Provider stream ended before completion$/);
    assert.deepEqual(Buffer.concat(observed.output), first);
    assert.deepEqual(observed.usages.at(-1), { promptTokens: 7, completionTokens: null });
    assert.deepEqual([...new Set(observed.statuses)], [502]);
    assert.equal(observed.failed, true);
  });
});
